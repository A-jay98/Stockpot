import type { CaptureLine, Product } from '../../../offline/replica'
import type { Row } from '../items'

/** One receipt line as the trip's receipt review shows it. */
export type ReviewLine = {
  line: CaptureLine
  product: Product | null
  /** The ticked item it matched, while that item is still in the cart. */
  row?: Row
  /** matched: same as ticked; fixed: the receipt changes the amount; extra: not on the list. */
  kind: 'matched' | 'fixed' | 'extra'
  /** "Matched", "was × 2", "Not on list", "Skipped". */
  tag: string
  /** "3 lb", "× 2". */
  amount: string
  /** Put away (not skipped). */
  keep: boolean
}

export type ReceiptReviewModel = {
  lines: ReviewLine[]
  matched: number
  fixed: number
  extras: number
  /** Ticked in the trip but on no receipt line: put away as ticked. */
  notOnReceipt: Row[]
}

/** "× 2" for pieces, "3 lb" for the rest, "" when unknown. */
export function amountText(
  qty: string | null | undefined,
  unit: string | null | undefined,
): string {
  if (!qty) return ''
  const q = String(Number(qty))
  return !unit || unit === 'ea' ? `× ${q}` : `${q} ${unit}`
}

const sameAmount = (row: Row, line: CaptureLine) =>
  Number(row.qty) === Number(line.qty) && (row.unit ?? 'ea') === (line.unit ?? 'ea')

/** A line the commit can add (mirrors `included` in internal/capture/commit.go). */
const addable = (l: CaptureLine) =>
  (l.state === 'proposed' || l.state === 'needs_you') &&
  l.kind !== 'not_food' &&
  (!!l.productId || !!l.name?.trim())

/**
 * Pairs the receipt's lines with the cart for review. The pairing itself is the server's
 * (capture_line.shoppingItemId, set by reconcile.go); this only lays it out. Lines that can't be
 * added (a bag fee, an unreadable line) are left out; skipped extras stay so they can be kept.
 */
export function reviewLines(
  lines: CaptureLine[],
  cart: Row[],
  products: Map<string, Product>,
): ReceiptReviewModel {
  const cartById = new Map(cart.map((r) => [r.id, r]))
  const out: ReviewLine[] = []
  for (const line of [...lines].sort((a, b) => a.n - b.n)) {
    const skipped = line.state === 'skipped' && (!!line.productId || !!line.name?.trim())
    if (!addable(line) && !skipped) continue
    const product = line.productId ? (products.get(line.productId) ?? null) : null
    const amount = amountText(line.qty, line.unit)
    if (line.shoppingItemId) {
      const row = cartById.get(line.shoppingItemId)
      const fixed = !!row && !!line.qty && !sameAmount(row, line)
      const was = row ? amountText(row.qty, row.unit) : ''
      out.push({
        line,
        product,
        row,
        kind: fixed ? 'fixed' : 'matched',
        tag: fixed && was ? `was ${was}` : 'Matched',
        amount,
        keep: !skipped,
      })
    } else {
      out.push({
        line,
        product,
        kind: 'extra',
        tag: skipped ? 'Skipped' : 'Not on list',
        amount,
        keep: !skipped,
      })
    }
  }
  // Only kept lines take their item; a skipped line's item is put away as ticked.
  const claimed = new Set(
    lines
      .filter((l) => l.state !== 'skipped')
      .map((l) => l.shoppingItemId)
      .filter(Boolean),
  )
  return {
    lines: out,
    matched: out.filter((l) => l.kind !== 'extra').length,
    fixed: out.filter((l) => l.kind === 'fixed').length,
    extras: out.filter((l) => l.kind === 'extra' && l.keep).length,
    notOnReceipt: cart.filter((r) => !claimed.has(r.id)),
  }
}
