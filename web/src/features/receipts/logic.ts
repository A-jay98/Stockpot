import type { CommandPayloads } from '../../offline/commands'
import type {
  Capture,
  CaptureLine,
  Product,
  ProductStat,
  ShoppingItem,
  StockItem,
} from '../../offline/replica'
import { discounts, paid } from './prices'

/**
 * Receipt review. Saving a receipt keeps its prices; it changes the Kitchen, the List or an amount
 * only where the user picked that for a line (internal/capture/save.go).
 */

type SaveLines = CommandPayloads['capture.receipt.save']['lines']
type Amount = { qty: string; unit: string }

/** One thing bought: its receipt lines (a till often prints two of a thing as two lines). */
export type ReviewRow = {
  line: CaptureLine
  /** Further lines of the same product and size. */
  more: CaptureLine[]
  /** How many the receipt has, over all its lines. */
  count: number
  /** What was paid: money off is taken off. */
  cents: number | null
  /** The money off printed under it, in cents; 0 without any. */
  off: number
  product: Product | null
  name: string
  /**
   * ticked: crossed off already; open: still on the List; extra: on neither; other: not food, or
   * left out by the user; kept: undo left it in the Kitchen, so saving again skips it.
   */
  kind: 'ticked' | 'open' | 'extra' | 'other' | 'kept'
  /** The List item an open row would cross off. */
  item?: { id: string; title: string }
  /** What a ticked item was put away as, or its amount in the cart. */
  have?: { qty: string | null; unit: string | null }
  /** The receipt's amount, where it differs from `have` and can be applied. */
  receipt?: Amount
  /** The stock a ticked item was put away as; unset while it is in the cart. */
  stockItemId?: string
}

export type OpenItem = Pick<ShoppingItem, 'id' | 'productId'> & { title: string }

export type ReviewWorld = {
  products: Map<string, Product>
  /** Unticked List items, oldest first. */
  open: OpenItem[]
  /** Stock of ticked items by id; `changed` was used or moved since, so its amount stays. */
  stock: Map<string, StockItem & { changed: boolean }>
  /** The cart being put away with this receipt (Finish trip). */
  cart: Map<string, Pick<ShoppingItem, 'qty' | 'unit'>>
}

const counted = (unit: string | null | undefined) => !unit || unit === 'ea'

/** Decimal text without binary float noise. */
const times = (qty: string, n: number) => String(Number((Number(qty) * n).toFixed(4)))

const sameThing = (a: CaptureLine, b: CaptureLine) =>
  !!a.productId &&
  a.productId === b.productId &&
  a.unit === b.unit &&
  Number(a.qty ?? 0) === Number(b.qty ?? 0)

/** The receipt's lines as review shows them, in printed order, discounts on their items. */
export function reviewRows(lines: CaptureLine[], world: ReviewWorld): ReviewRow[] {
  const rows: ReviewRow[] = []
  const { off, folded } = discounts(lines)
  const sorted = lines.filter((l) => !folded.has(l.id)).sort((a, b) => a.n - b.n)
  const left = (l: CaptureLine) =>
    l.kind === 'not_food' || l.state === 'skipped' || l.state === 'added'
  // Lines paired with a ticked item lead their group, wherever they are printed.
  const paired = sorted.filter((l) => l.shoppingItemId && !left(l))
  for (const line of [...paired, ...sorted.filter((l) => !paired.includes(l))]) {
    const product = line.productId ? (world.products.get(line.productId) ?? null) : null
    const group =
      !left(line) &&
      !line.shoppingItemId &&
      rows.find((r) => !left(r.line) && sameThing(r.line, line))
    const price = paid(line, off)
    if (group) {
      group.more.push(line)
      group.count += Math.max(line.count, 1)
      if (price.cents != null) group.cents = (group.cents ?? 0) + price.cents
      group.off += price.off
      continue
    }
    rows.push({
      line,
      more: [],
      count: Math.max(line.count, 1),
      ...price,
      product,
      name: product?.name ?? line.name ?? line.raw,
      kind:
        line.state === 'added'
          ? 'kept'
          : left(line)
            ? 'other'
            : line.shoppingItemId
              ? 'ticked'
              : 'extra',
    })
  }
  rows.sort((a, b) => a.line.n - b.line.n)

  // Offer open List items: the same product first, then the same ingredient, each once
  // (Pair in internal/capture/reconcile.go).
  const ingredient = (p: Product | null | undefined) => p?.ingredientId ?? null
  const taken = new Set<string>()
  const offer = (hit: (r: ReviewRow, i: OpenItem) => boolean) => {
    for (const r of rows) {
      if (r.kind !== 'extra') continue
      const i = world.open.find((x) => !taken.has(x.id) && hit(r, x))
      if (!i) continue
      taken.add(i.id)
      r.kind = 'open'
      r.item = { id: i.id, title: i.title }
    }
  }
  offer((r, i) => !!r.line.productId && r.line.productId === i.productId)
  offer((r, i) => {
    const want = r.line.ingredientId ?? ingredient(r.product)
    return !!want && want === ingredient(i.productId ? world.products.get(i.productId) : null)
  })

  for (const r of rows) {
    if (r.kind !== 'ticked') continue
    const inCart = world.cart.get(r.line.shoppingItemId ?? '')
    const stock = world.stock.get(r.line.stockItemIds[0] ?? '')
    if (inCart) r.have = { qty: inCart.qty, unit: inCart.unit }
    else if (stock?.amountKind === 'exact') r.have = { qty: stock.quantity, unit: stock.unit }
    if (!r.have) continue
    if (!inCart) r.stockItemId = stock?.id
    if (inCart || (stock && !stock.changed)) r.receipt = differs(r)
  }
  return rows
}

/** The receipt's amount if it says something else than what is there. */
function differs(r: ReviewRow): Amount | undefined {
  const { line, have, count } = r
  if (!have) return undefined
  if (line.qty && line.unit) {
    const qty = times(line.qty, count)
    const same = (have.unit ?? 'ea') === line.unit && Number(have.qty) === Number(qty)
    return same ? undefined : { qty, unit: line.unit }
  }
  // No size printed: only the number of pieces can differ.
  if (!counted(have.unit) || Number(have.qty ?? 1) === count) return undefined
  return { qty: String(count), unit: 'ea' }
}

/** What the user picked for a row (by its first line's id). */
export type RowPick = {
  /** Cross off (open) or add to the Kitchen (extra). */
  on?: boolean
  /** How many of them are for this kitchen. */
  count?: number
  /** A weighed item's amount for this kitchen. */
  qty?: string
  /** Take the receipt's amount for a ticked item. */
  useReceipt?: boolean
}
export type Picks = Record<string, RowPick>

/** What was picked when an undone receipt was last saved, by its lines' ids now. */
export const lastPicks = (c: Capture): Picks =>
  Object.fromEntries(
    Object.values(c.summary.picks ?? {}).map((p) => [
      p.id,
      {
        on: p.action === 'tick' || p.action === 'add',
        useReceipt: p.action === 'amount',
        ...(p.count && { count: p.count }),
        ...(p.qty && p.action !== 'amount' && { qty: p.qty }),
      },
    ]),
  )

/** Sold by weight: edited as an amount, not a number of packs. */
export const weighed = (r: Pick<ReviewRow, 'line' | 'count'>) =>
  r.count === 1 && !!r.line.qty && (r.line.unit === 'kg' || r.line.unit === 'lb')

/** A List match starts as "cross it off"; anything not on the List starts as price only. */
export const isOn = (r: ReviewRow, p: RowPick | undefined) =>
  r.kind === 'open' ? (p?.on ?? true) : r.kind === 'extra' ? (p?.on ?? false) : false

/** The row can go in the Kitchen: it has a product or a name. */
export const named = (r: ReviewRow) => !!r.product || !!r.line.name?.trim()

/**
 * The capture.receipt.save lines for these picks. `putAway` maps cart items to the stock they were
 * just put away as.
 */
export function saveLines(
  rows: ReviewRow[],
  picks: Picks,
  putAway: Map<string, string> = new Map(),
): SaveLines {
  return rows.flatMap((r): SaveLines => {
    if (r.kind === 'other' || r.kind === 'kept') return []
    const p = picks[r.line.id]
    const id = r.line.id
    let first: SaveLines[number] = { id, action: 'price' }
    if (isOn(r, p) && (r.item || named(r))) {
      const amount =
        p?.qty && weighed(r)
          ? { qty: p.qty, unit: r.line.unit as string }
          : { count: Math.min(p?.count ?? r.count, 100) }
      first = r.item
        ? { id, action: 'tick', shoppingItemId: r.item.id, ...amount }
        : { id, action: 'add', ...amount }
    } else if (p?.useReceipt && r.receipt) {
      const stockItemId = r.stockItemId ?? putAway.get(r.line.shoppingItemId ?? '')
      if (stockItemId) first = { id, action: 'amount', stockItemId, ...r.receipt }
    }
    return [first, ...r.more.map((l) => ({ id: l.id, action: 'price' as const }))]
  })
}

/** What saving will do, for the button's caption. */
export function saveText(rows: ReviewRow[], picks: Picks): string {
  const n = (f: (r: ReviewRow) => boolean | undefined) => rows.filter(f).length
  const prices = n((r) => r.kind !== 'other' && r.kind !== 'kept' && r.cents != null)
  const tick = n((r) => r.kind === 'open' && isOn(r, picks[r.line.id]))
  const add = n((r) => r.kind === 'extra' && named(r) && isOn(r, picks[r.line.id]))
  const amounts = n((r) => !!r.receipt && picks[r.line.id]?.useReceipt)
  return [
    `Saves ${prices} ${prices === 1 ? 'price' : 'prices'}`,
    tick && `crosses off ${tick}`,
    add && `adds ${add} to Kitchen`,
    amounts && `changes ${amounts} ${amounts === 1 ? 'amount' : 'amounts'}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** "$2.49" from cents, "-$1.00" for money off. */
export const money = (cents: number) =>
  `${cents < 0 ? '-' : ''}$${(Math.abs(cents) / 100).toFixed(2)}`

/** "× 2" for pieces, "3 lb" for the rest, "" when unknown. */
export function amountText(qty: string | null | undefined, unit: string | null | undefined) {
  if (!qty) return ''
  const q = String(Number(qty))
  return counted(unit) ? `× ${q}` : `${q} ${unit}`
}

/** What a line says was bought: "2 × 454 g", "1.2 kg", "× 3". */
export function boughtText(l: { qty: string | null; unit: string | null; count: number }) {
  const size = l.qty && !(counted(l.unit) && Number(l.qty) === 1) ? amountText(l.qty, l.unit) : ''
  if (l.count > 1)
    return size ? `${l.count} ${size.startsWith('×') ? size : `× ${size}`}` : `× ${l.count}`
  return size
}

/** One past purchase of a product, from a saved receipt. prices.ts compares them. */
export type Purchase = {
  line: CaptureLine
  capture: Capture
  at: string
  /** What was paid for all of its count: money off is taken off, a user's correction wins. */
  cents: number | null
  /** The money off printed under it, in cents; 0 without any. */
  off: number
}

const kept = new Set<CaptureLine['state']>(['added', 'recorded'])

/** When a receipt's shopping was done. */
export const boughtAt = (c: Capture) => c.purchasedAt ?? c.createdAt

/**
 * Purchases of these products on saved receipts, newest first. An undone receipt still has its
 * prices. `lines` are all lines of their receipts, for the discounts printed under them.
 */
export function purchases(
  productIds: string[],
  lines: CaptureLine[],
  captures: Map<string, Capture>,
): Purchase[] {
  const want = new Set(productIds)
  const { off } = discounts(lines)
  return lines
    .flatMap((line): Purchase[] => {
      const capture = captures.get(line.captureId)
      if (!line.productId || !want.has(line.productId) || !kept.has(line.state)) return []
      if (capture?.kind !== 'receipt' || capture.status !== 'committed') return []
      return [{ line, capture, at: boughtAt(capture), ...paid(line, off) }]
    })
    .sort((a, b) => b.at.localeCompare(a.at) || a.line.n - b.line.n)
}

export type LastBought = { at: string; storeId: string | null; cents: number | null }

/**
 * The last time a product was bought: its newest receipt, or a later tick without one. Ticks carry
 * no price.
 */
export function lastBought(list: Purchase[], stats: ProductStat[]): LastBought | null {
  const day = (iso: string) => new Date(iso).toDateString()
  const p = list[0]
  const tick = stats
    .filter((s) => s.lastBoughtAt && s.timesBought > 0)
    // The per-store row says where; the store-less one covers every purchase.
    .sort(
      (a, b) =>
        (b.lastBoughtAt ?? '').localeCompare(a.lastBoughtAt ?? '') ||
        Number(!a.storeId) - Number(!b.storeId),
    )[0]
  if (
    p &&
    (!tick?.lastBoughtAt || p.at >= tick.lastBoughtAt || day(p.at) === day(tick.lastBoughtAt))
  )
    return { at: p.at, storeId: p.capture.storeId, cents: p.cents }
  return tick?.lastBoughtAt ? { at: tick.lastBoughtAt, storeId: tick.storeId, cents: null } : null
}

/** A receipt's total: as printed, else the sum of its lines. */
export function receiptTotal(c: Capture, lines: CaptureLine[] = []): number | null {
  if (c.summary.total_cents) return c.summary.total_cents
  const sum = lines.reduce((a, l) => a + (l.priceCents ?? 0), 0)
  return sum || null
}
