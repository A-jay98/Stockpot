import { convert, dimensionOf, type Rat, rat } from '../../lib/units'
import type { CaptureLine, Ingredient, Product } from '../../offline/replica'
import type { Purchase } from './logic'

/**
 * An item's price history (approved design: compare the same food across brands, big packs count,
 * the usual price is the last one paid). Everything is worked out from saved receipts on the
 * device, so it works offline and covers receipts saved before this existed.
 */

/** Money off the whole receipt rather than the item above it. */
const wholeReceipt =
  /\b(order|basket|sub-?total|total|gift|points|coupon book|employee|staff|senior|student)\b/i

/**
 * Money off printed under an item, by the id of the item's line, as positive cents. A discount
 * belongs to the nearest line above that costs more than it, past other discounts and small fees
 * (a bottle deposit).
 */
export function discounts(lines: CaptureLine[]): Map<string, number> {
  const out = new Map<string, number>()
  const byReceipt = new Map<string, CaptureLine[]>()
  for (const l of lines) {
    const receipt = byReceipt.get(l.captureId)
    if (receipt) receipt.push(l)
    else byReceipt.set(l.captureId, [l])
  }
  for (const receipt of byReceipt.values()) {
    const sorted = receipt.sort((a, b) => a.n - b.n)
    sorted.forEach((d, i) => {
      const off = -(d.priceCents ?? 0)
      if (off <= 0 || wholeReceipt.test(`${d.raw} ${d.name ?? ''}`)) return
      for (let j = i - 1; j >= 0; j--) {
        const l = sorted[j] as CaptureLine
        const cents = l.priceCents ?? 0
        if (cents < 0 || (l.kind === 'not_food' && !l.productId && cents <= off)) continue
        const before = out.get(l.id) ?? 0
        if (cents - before > off) out.set(l.id, before + off)
        return
      }
    })
  }
  return out
}

export type Price = Purchase & {
  product: Product | undefined
  /** The size of one, where known; `guessed` when the receipt didn't print it. */
  size: { qty: string; unit: string } | null
  guessed: boolean
  /** Cents per display unit of the history; null when it can't be compared. */
  per: number | null
  /** check: looks misread, so it is left out until confirmed; out: the user left it out. */
  status: 'ok' | 'check' | 'out'
}

/** What prices are compared by: "per 100 g", "each". */
export type PriceUnit = { label: string; base: string; factor: number }

export type StorePrice = { key: string; last: Price }

export type PriceHistory = {
  unit: PriceUnit | null
  /** Newest first, with the ones that are left out. */
  prices: Price[]
  /** The ones that count and compare, newest first. */
  compared: Price[]
  /** Last price paid at each store, cheapest first. */
  stores: StorePrice[]
}

export const storeKey = (p: Purchase) =>
  p.capture.storeId ?? p.capture.storeText?.trim().toLowerCase() ?? ''

/** No size on the receipt: nothing printed, or just "1". */
const bare = (l: CaptureLine) => !l.qty || !l.unit || (l.unit === 'ea' && Number(l.qty) === 1)

const number = (r: Rat) => Number(r.n) / Number(r.d)

/** "454 g", "2 L" as printed on a pack (Product.package). */
function packSize(text: string | null | undefined) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(kg|g|ml|l|lb|oz)\s*$/i.exec(text ?? '')
  return m
    ? { qty: (m[1] as string).replace(',', '.'), unit: (m[2] as string).toLowerCase() }
    : null
}

/** The size each was, else what the same product was last time, there or anywhere. */
function sizeOf(p: Purchase, list: Purchase[], product: Product | undefined) {
  if (!bare(p.line)) return { qty: p.line.qty as string, unit: p.line.unit as string }
  const same = list.filter((o) => o.line.productId === p.line.productId && !bare(o.line))
  const near = (l: Purchase[]) => l.find((o) => o.at <= p.at) ?? l.at(-1) // newest first
  const hit = near(same.filter((o) => storeKey(o) === storeKey(p))) ?? near(same)
  if (hit) return { qty: hit.line.qty as string, unit: hit.line.unit as string }
  return packSize(product?.package)
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2
}

function unitFor(base: string, sizes: number[], ingredient: Ingredient | undefined): PriceUnit {
  const big = median(sizes) >= 1000
  if (base === 'g')
    return big ? { label: 'per kg', base, factor: 1000 } : { label: 'per 100 g', base, factor: 100 }
  if (base === 'ml')
    return big ? { label: 'per L', base, factor: 1000 } : { label: 'per 100 ml', base, factor: 100 }
  if (base === 'ea') {
    const dozens = /(^|-)eggs?$/.test(ingredient?.slug ?? '') && median(sizes) >= 6
    return dozens ? { label: 'a dozen', base, factor: 12 } : { label: 'each', base, factor: 1 }
  }
  return { label: `a ${base}`, base, factor: 1 }
}

/** `purchases` (newest first) of the products that count as one food, made comparable. */
export function priceHistory(
  list: Purchase[],
  products: Map<string, Product>,
  ingredient?: Ingredient,
): PriceHistory {
  const rows = list.map((p) => {
    const product = products.get(p.line.productId ?? '')
    const size = sizeOf(p, list, product)
    const one = size ?? { qty: '1', unit: 'ea' }
    const into = (base: string) => {
      const q = rat(one.qty)
      const r = q && convert(q, one.unit, base, product?.conversions, ingredient?.conversions)
      return r && r.n > 0n ? number(r) : null
    }
    return { p, product, size, guessed: !!size && bare(p.line), into, unit: one.unit }
  })

  // Compare by whatever most of the prices can be put in; by weight or volume when it's a tie.
  const priced = rows.filter((r) => (r.p.cents ?? 0) > 0 && r.p.line.priceState !== 'out')
  const counts = priced.map((r) => r.unit).filter((u) => dimensionOf(u) === 'count')
  let base: string | null = null
  let best = 0
  for (const b of new Set(['g', 'ml', ...counts])) {
    const n = priced.filter((r) => r.into(b) !== null).length
    if (n > best) [base, best] = [b, n]
  }
  const amounts = base ? priced.map((r) => r.into(base)).filter((n): n is number => n !== null) : []
  const unit = base ? unitFor(base, amounts, ingredient) : null

  const prices = rows.map(({ p, product, size, guessed, into }): Price => {
    const each = unit && into(unit.base)
    const per =
      each && p.cents ? (p.cents / (each * Math.max(p.line.count, 1))) * (unit?.factor ?? 1) : null
    return { ...p, product, size, guessed, per, status: p.line.priceState === 'out' ? 'out' : 'ok' }
  })

  // More than three times what it mostly costs, or under a third: probably misread.
  const live = prices.filter((p) => p.status === 'ok' && p.per !== null)
  const middle = live.length > 2 ? median(live.map((p) => p.per as number)) : null
  const odd = live.filter((p) => {
    if (middle === null || p.line.priceState === 'ok') return false
    const r = (p.per as number) / middle
    return r > 3 || r < 1 / 3
  })
  if (odd.length * 2 < live.length) for (const p of odd) p.status = 'check'

  const compared = live.filter((p) => p.status === 'ok')
  const seen = new Map<string, StorePrice>()
  for (const p of compared) {
    const key = storeKey(p)
    if (!seen.has(key)) seen.set(key, { key, last: p })
  }
  const stores = [...seen.values()].sort((a, b) => (a.last.per ?? 0) - (b.last.per ?? 0))
  return { unit, prices, compared, stores }
}

/**
 * The products whose prices are one history: the same food of any brand, without those the user
 * keeps apart. A product without an ingredient, or kept apart, is on its own.
 */
export function comparedWith(product: Product, all: Product[]): Product[] {
  if (!product.ingredientId || product.priceApart) return [product]
  return all.filter((p) => p.ingredientId === product.ingredientId && !p.priceApart)
}

/** Round values for a price axis covering lo..hi, in cents. */
export function priceTicks(lo: number, hi: number): number[] {
  const pad = Math.max((hi - lo) * 0.1, hi * 0.04, 1)
  const from = Math.max(0, lo - pad)
  const to = hi + pad
  const raw = (to - from) / 3
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = Math.max(1, mag * ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10))
  const ticks: number[] = []
  for (let i = Math.floor(from / step); ; i++) {
    ticks.push(Math.round(i * step))
    if (i * step >= to) return ticks
  }
}

/** Cents from "1.50" or "1,50"; null when it isn't an amount of money. */
export function parseMoney(text: string): number | null {
  const m = /^\$?\s*(\d{1,4})(?:[.,](\d{1,2}))?$/.exec(text.trim())
  if (!m) return null
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'))
}
