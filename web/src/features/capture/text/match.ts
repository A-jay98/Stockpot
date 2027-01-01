import { type Index, search } from '../../catalog/suggest'
import { normalize } from '../../catalog/suggest/text'
import type { ParsedItem } from './parse'

/** One typed item and what it matched. */
export type Draft = {
  item: ParsedItem
  /** The household product it is (by name, learned name or its ingredient). */
  productId?: string
  /** Else the ingredient a new product is made for. */
  ingredientId?: string
  /** The new product's name; null for a product match (the product's name shows). */
  name: string | null
  matchSource: 'memory' | 'rule' | 'llm' | 'none'
  confidence?: number
  /** A store named in the item ("milk from Costco"). */
  storeId?: string
}

/**
 * Matches parsed items with the shopping autocomplete's engine: household products first (their own
 * and learned names), then ingredients. Only a confident top hit counts (every word matched by
 * prefix or within the typo budget); anything else is a new product named as typed.
 */
export function matchItems(items: ParsedItem[], index: Index, now = Date.now()): Draft[] {
  return items.map((item) => {
    const blank: Draft = { item, name: item.name || null, matchSource: 'none' }
    if (!item.name) return blank
    const { parsed, suggestions } = search(index, item.name, now)
    const top = suggestions[0]
    const storeId = parsed.storeId
    // A store word was the store, not the food: name the rest.
    const name = storeId ? cap(parsed.text) || item.name : item.name
    if (!top?.confident) return { ...blank, name, storeId }
    const e = top.entry
    if (e.kind === 'product' && e.productId)
      return {
        item,
        productId: e.productId,
        name: null,
        matchSource: 'memory',
        confidence: Math.min(top.text, 1),
        storeId,
      }
    // An ingredient: keep the words as typed when they are its name, else its proper name
    // ("cilantor" → Cilantro).
    const typed = normalize(parsed.text)
    const own = top.tier === 0 && top.direct && typed.length >= e.nameNorm.length - 2
    return {
      item,
      ingredientId: e.ingredientId,
      name: own ? name : e.name,
      matchSource: 'rule',
      confidence: top.tier === 0 ? 0.95 : 0.85,
      storeId,
    }
  })
}

const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)
