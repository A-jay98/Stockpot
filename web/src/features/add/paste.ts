import type { Ingredient, Product } from '../../offline/replica'
import { type Draft, matchItems } from '../capture/text/match'
import { KNOWN_PAIRS, type ParsedItem, parseText } from '../capture/text/parse'
import type { PickedItem } from '../catalog/picked'
import { type Index, search } from '../catalog/suggest'

/**
 * Paste a list (architecture-ux-aplus §2): nothing is read while typing; Review parses the text
 * with the quick-add rules and matches each item with the autocomplete's engine. Pure, so the
 * sheet only renders it.
 */

/** Known item: it is what was typed. Match: typed words matched something named otherwise. */
export type PasteStatus = 'known' | 'match' | 'new'

export type PasteRow = {
  item: ParsedItem
  /** The name as typed (amounts, dates, places and stores read off), capitalised. */
  typed: string
  status: PasteStatus
  /** The matched product's or ingredient's own name (known and match rows). */
  matchName?: string
  draft: Draft
}

const cap = (s: string) => (s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s)
// Only the very name is a "Known item". A plural or accent apart is still matched (lemon is
// Lemons), but shown as a match, so it can be switched to a new item.
const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase()

export function reviewPaste(
  text: string,
  index: Index,
  products: Map<string, Product>,
  ingredients: Map<string, Ingredient>,
  today: string,
  pairs: Iterable<string> = KNOWN_PAIRS,
  now = Date.now(),
): PasteRow[] {
  const items = parseText(text, today, pairs).filter((i) => i.name)
  return matchItems(items, index, now).map((draft) => {
    // A store word ("milk from Costco") is the store, not part of the name.
    const typed = cap(search(index, draft.item.name, now).parsed.text || draft.item.name)
    const matchName = draft.productId
      ? products.get(draft.productId)?.name
      : draft.ingredientId
        ? // Its proper name, even when the words were nearly it ("toothpast" is Toothpaste).
          (ingredients.get(draft.ingredientId)?.name ?? draft.name ?? undefined)
        : undefined
    if (!matchName) return { item: draft.item, typed, status: 'new', draft }
    return {
      item: draft.item,
      typed,
      status: same(matchName, typed) ? 'known' : 'match',
      matchName,
      draft,
    }
  })
}

/** The quantity a line says: "2 x 500 g" is 1000 g; a level or nothing is undefined. */
function qtyOf(item: ParsedItem): string | undefined {
  if (item.level || !item.qty) return undefined
  const n = Number(item.qty)
  return item.count && item.count > 1 && Number.isFinite(n) ? String(n * item.count) : item.qty
}

/**
 * What a row adds. A match keeps the match's own name and ids; a row flipped to new (or with no
 * match) is exactly what was typed, with no ids, so the typed words never become a learned name.
 */
export function rowPick(row: PasteRow, asNew: boolean): PickedItem {
  const { item, draft } = row
  const qty = qtyOf(item)
  const amount = {
    ...(qty ? { qty, qtyTyped: true } : {}),
    ...(qty && item.unit ? { unit: item.unit, unitTyped: true } : {}),
  }
  const storeIds = draft.storeId ? [draft.storeId] : []
  const store = draft.storeId ? { storeTyped: true } : {}
  if (asNew || row.status === 'new' || !row.matchName)
    return { name: row.typed, asTyped: true, storeIds, ...amount, ...store }
  return {
    name: row.matchName,
    ...(draft.productId ? { productId: draft.productId } : {}),
    ...(draft.ingredientId ? { ingredientId: draft.ingredientId } : {}),
    storeIds,
    ...amount,
    ...store,
  }
}
