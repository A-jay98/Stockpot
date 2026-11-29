import type { StockItem } from '../../offline/replica'
import { add, cmp, isZero, splitEvenly, sub } from './decimal'
import { amountLabel } from './status'

/** One part of a split: a quantity (exact items, in the item's unit) or a count of portions. */
export type PartAmount = { quantity?: string; portions?: number }

export type SplitPlan =
  | { ok: true; parts: PartAmount[]; taken: PartAmount; left: PartAmount; gone: boolean }
  | { ok: false; error: string }

type Have = Pick<StockItem, 'amountKind' | 'quantity' | 'unit' | 'portions'>

const decimal = /^\d{1,12}(\.\d{1,6})?$/

/** A typed part amount, or null when it isn't a positive number of the right shape. */
export function parsePart(kind: Have['amountKind'], text: string): PartAmount | null {
  const s = text.trim().replace(',', '.')
  if (kind === 'portions') {
    if (!/^\d{1,6}$/.test(s) || Number(s) <= 0) return null
    return { portions: Number(s) }
  }
  // Same limits as the server's units.ParseQuantity (at most 18 characters).
  if (!decimal.test(s) || s.length > 18 || isZero(s)) return null
  return { quantity: s }
}

const label = (it: Have, a: PartAmount) =>
  amountLabel({ ...it, level: null, quantity: a.quantity ?? null, portions: a.portions ?? null })

/**
 * Mirrors the server's inventory.PlanSplit: with `want` null the n parts share the item evenly;
 * otherwise each part brings its own amount and parts that add up to more than the item are refused.
 * Shared by the split sheet, the optimistic reducer and the capture split block (`split.amounts`).
 */
export function planSplit(it: Have, n: number, want: PartAmount[] | null): SplitPlan {
  if (it.amountKind === 'level') return { ok: false, error: "A rough-level item can't be split." }
  if (n < 1 || (want && want.length !== n)) return { ok: false, error: 'Give one amount per part.' }
  if (it.amountKind === 'portions') {
    const have = it.portions ?? 0
    const parts =
      want ??
      Array.from({ length: n }, (_, i) => ({
        portions: Math.floor(have / n) + (i < have % n ? 1 : 0),
      }))
    if (parts.some((p) => !p.portions || p.portions <= 0))
      return { ok: false, error: `Too little left to split into ${n} parts.` }
    const sum = parts.reduce((s, p) => s + (p.portions ?? 0), 0)
    if (sum > have)
      return {
        ok: false,
        error: `The parts add up to ${label(it, { portions: sum })}, more than the ${label(it, { portions: have })} left.`,
      }
    return {
      ok: true,
      parts,
      taken: { portions: sum },
      left: { portions: have - sum },
      gone: have === sum,
    }
  }
  const have = it.quantity ?? '0'
  const parts = want ?? splitEvenly(have, n).map((quantity) => ({ quantity }))
  if (parts.some((p) => !p.quantity || isZero(p.quantity)))
    return { ok: false, error: `Too little left to split into ${n} parts.` }
  const sum = parts.reduce((s, p) => add(s, p.quantity ?? '0'), '0')
  if (cmp(sum, have) > 0)
    return {
      ok: false,
      error: `The parts add up to ${label(it, { quantity: sum })}, more than the ${label(it, { quantity: have })} left.`,
    }
  const left = sub(have, sum)
  return { ok: true, parts, taken: { quantity: sum }, left: { quantity: left }, gone: isZero(left) }
}

/** What the item keeps if the typed parts are cut off; parts not filled in yet count as nothing. */
export function leftAfter(it: Have, typed: (PartAmount | null)[]): { text: string; over: boolean } {
  if (it.amountKind === 'portions') {
    const left = (it.portions ?? 0) - typed.reduce((s, p) => s + (p?.portions ?? 0), 0)
    return { text: label(it, { portions: Math.abs(left) }), over: left < 0 }
  }
  const sum = typed.reduce((s, p) => add(s, p?.quantity ?? '0'), '0')
  const have = it.quantity ?? '0'
  const over = cmp(sum, have) > 0
  return { text: label(it, { quantity: over ? sub(sum, have) : sub(have, sum) }), over }
}
