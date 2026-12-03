import type { components } from '../../../api/schema'
import type { CaptureLine, Location, LocationKind } from '../../../offline/replica'
import { type Index, search } from '../../catalog/suggest'
import { normalize } from '../../catalog/suggest/text'
import { lineLocation } from '../plan'
import type { ParsedItem } from './parse'

export type CaptureLineInput = components['schemas']['CaptureLineInput']
export type TextGuess = components['schemas']['CaptureTextGuess']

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
  /** Where it goes when the text didn't say: the server's guess. */
  kind?: LocationKind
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

/** Names the server should place: drafts with a name and no product or ingredient. */
export function unmatched(drafts: Draft[]): string[] {
  const out = new Map<string, string>()
  for (const d of drafts) {
    if (d.productId || d.ingredientId || !d.name) continue
    const k = guessKey(d.name)
    if (!out.has(k)) out.set(k, d.name.slice(0, MAX_NAME))
  }
  return [...out.values()]
}

/** The key a server guess is remembered under: the name as sent. */
/** The server takes names up to this long; longer ones are sent (and remembered) cut. */
const MAX_NAME = 200

export const guessKey = (name: string) => name.slice(0, MAX_NAME).trim().toLowerCase()

/** Applies the server's guesses (by the name that was sent) to drafts that matched nothing. */
export function applyGuesses(
  drafts: Draft[],
  guessFor: (name: string) => TextGuess | undefined,
): Draft[] {
  return drafts.map((d) => {
    if (d.productId || d.ingredientId || !d.name) return d
    const g = guessFor(guessKey(d.name))
    if (!g) return d
    const item = { ...d.item }
    if (item.qty === undefined && !item.level && g.qty && g.unit) {
      item.qty = g.qty
      item.unit = g.unit
    }
    return {
      ...d,
      item,
      ingredientId: g.ingredientId ?? undefined,
      name: g.name || d.name,
      matchSource: g.source === 'llm' ? 'llm' : 'rule',
      confidence: g.confidence,
      kind: g.locationKind ?? undefined,
    }
  })
}

/** The capture line for a draft. `id` is the line id the capture will use. */
export function draftLine(id: string, d: Draft, locations: Location[]): CaptureLineInput {
  const it = d.item
  const kind = it.location ?? d.kind
  // Only a place the text (or the guess) named; otherwise the commit picks the product's usual one.
  const loc = kind ? lineLocation(locations, null, kind) : undefined
  return {
    id,
    raw: it.raw.slice(0, 300),
    name: d.productId ? null : (d.name?.slice(0, 200) ?? null),
    qty: it.level ? null : (it.qty ?? null),
    unit: it.level ? null : (it.unit ?? null),
    count: it.count ?? null,
    kind: 'food',
    productId: d.productId ?? null,
    ingredientId: d.productId ? null : (d.ingredientId ?? null),
    matchSource: d.matchSource,
    matchConfidence: d.confidence ?? null,
    locationId: loc && loc.kind === kind ? loc.id : null,
    expiresOn: it.expiresOn ?? null,
    expiryKind: it.expiresOn ? (it.expiryKind ?? 'use_by') : null,
    amountKind: it.level ? 'level' : 'exact',
    level: it.level ?? null,
    state: d.productId || d.name ? 'proposed' : 'needs_you',
  }
}

/** The line as the replica will hold it, for showing the list before anything is saved. */
export function previewLine(captureId: string, n: number, l: CaptureLineInput): CaptureLine {
  const now = new Date(0).toISOString()
  return {
    id: l.id,
    householdId: null,
    createdAt: now,
    updatedAt: now,
    rev: 0,
    captureId,
    n,
    raw: l.raw,
    name: l.name ?? null,
    qty: l.qty ?? null,
    unit: l.unit ?? null,
    count: l.count ?? 1,
    priceCents: null,
    kind: 'food',
    productId: l.productId ?? null,
    ingredientId: l.ingredientId ?? null,
    matchSource: l.matchSource ?? 'none',
    matchConfidence: l.matchConfidence ?? null,
    locationId: l.locationId ?? null,
    expiresOn: l.expiresOn ?? null,
    expiryKind: l.expiryKind ?? null,
    amountKind: l.amountKind ?? 'exact',
    level: l.level ?? null,
    split: null,
    state: l.state ?? 'proposed',
    stockItemIds: [],
    shoppingItemId: null,
    barcode: null,
  }
}
