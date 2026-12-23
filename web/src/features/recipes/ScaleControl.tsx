import { Lightbulb, Sparkles } from 'lucide-react'
import { useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import type { RecipeLine, RecipeStep } from '../../offline/replica'
import { Button, Stepper } from '../../ui'
import { useIngredientIndex } from './look'
import { requestScaleTips, type ScaleTip } from './match/assist'
import { amountOf } from './parts'
import { BATCHES, batchLabel, factorFor, panHints, type ScaledLine, scaleLines } from './scale'

export type Scale = {
  /** The recipe's own portions, when it says. */
  base: number | null
  /** Portions wanted (when base is known). */
  portions: number | null
  /** Batch multiplier (when base is unknown). */
  batch: number
  factor: number
}

const MAX_PORTIONS = 100

/** Wanted portions (or batch size) live in the URL: they survive reloads and go to the cook sheet. */
export function useScale(base: number | null | undefined): [Scale, (next: number | null) => void] {
  const [params, setParams] = useSearchParams()
  const b = base && base > 0 ? base : null
  const p = Number(params.get('portions'))
  const portions = b ? (Number.isInteger(p) && p >= 1 && p <= MAX_PORTIONS ? p : b) : null
  const x = Number(params.get('x'))
  const batch = !b && BATCHES.includes(x) ? x : 1
  const factor = b ? factorFor(b, portions) : batch
  const set = (next: number | null) =>
    setParams(
      (prev) => {
        const q = new URLSearchParams(prev)
        q.delete('portions')
        q.delete('x')
        if (next !== null) q.set(b ? 'portions' : 'x', String(next))
        return q
      },
      { replace: true },
    )
  return [{ base: b, portions, batch, factor }, set]
}

/** "?portions=6" / "?x=2" for links that carry the scale (the cook sheet). */
export function scaleSearch(s: Scale): string {
  if (s.factor === 1) return ''
  return s.base ? `?portions=${s.portions}` : `?x=${s.batch}`
}

/** Ingredient lines scaled by `factor`, keyed by line id, using matched ingredient slugs. */
export function useScaledLines(lines: RecipeLine[], factor: number): Map<string, ScaledLine> {
  const index = useIngredientIndex()
  return useMemo(
    () =>
      new Map(scaleLines(lines, factor, (id) => index.get(id)?.slug).map((l) => [l.line_id, l])),
    [lines, factor, index],
  )
}

/** − 6 portions + (or − ×2 + for recipes that don't say how many they serve). */
export function ScaleControl({
  scale,
  onChange,
}: {
  scale: Scale
  onChange: (next: number | null) => void
}) {
  const { base, portions, batch } = scale
  if (base && portions) {
    const go = (n: number) => onChange(n === base ? null : n)
    return (
      <Stepper
        label="portions"
        value={`${portions} ${portions === 1 ? 'portion' : 'portions'}`}
        onMinus={() => go(Math.max(1, portions - 1))}
        onPlus={() => go(Math.min(MAX_PORTIONS, portions + 1))}
      />
    )
  }
  const i = BATCHES.indexOf(batch)
  const go = (j: number) => {
    const next = BATCHES[Math.max(0, Math.min(BATCHES.length - 1, j))] as number
    onChange(next === 1 ? null : next)
  }
  return (
    <Stepper
      label="batch size"
      value={batchLabel(batch)}
      onMinus={() => go(i - 1)}
      onPlus={() => go(i + 1)}
    />
  )
}

/**
 * What changed and what didn't, for a scaled recipe: the rules in one line, pan sizes from the
 * method, and "Tips for this batch" from the assistant for what rules can't decide.
 */
export function ScaleNotes({
  recipeId,
  versionId,
  scale,
  steps,
  lines,
  onReset,
}: {
  /** Omitted for recipes that aren't saved: they get no tips from the assistant. */
  recipeId?: string
  versionId?: string
  scale: Scale
  steps: RecipeStep[]
  lines: ScaledLine[]
  onReset: () => void
}) {
  const [tips, setTips] = useState<{ key: string; tips: ScaleTip[] } | null>(null)
  const [busy, setBusy] = useState(false)
  const { factor } = scale
  const key = `${versionId}:${factor}`
  const pans = panHints(steps, factor)
  if (factor === 1) return null
  const what = scale.base
    ? `Scaled from ${scale.base} to ${scale.portions} ${scale.portions === 1 ? 'portion' : 'portions'}.`
    : `Scaled ${batchLabel(scale.batch)}.`
  const gentle = lines.some((l) => l.gentle)

  const ask = async () => {
    if (!recipeId || !versionId) return
    setBusy(true)
    try {
      const got = await requestScaleTips(recipeId, versionId, {
        factor,
        servings: scale.base ? (scale.portions ?? undefined) : undefined,
        lines: lines.map(lineText),
      })
      if (got) setTips({ key, tips: got })
    } finally {
      setBusy(false)
    }
  }
  const shown = tips?.key === key ? tips.tips : null

  return (
    <section
      aria-label="Scaling notes"
      className="flex flex-col gap-2 rounded-lg bg-brand-soft p-3 t-body-sm"
    >
      <p className="m-0">
        {what} Amounts are rounded to kitchen measures
        {gentle
          ? '; salt, spices, leavening and garlic go up (or down) a little less, so taste'
          : ''}
        . Times, temperatures and pans in the method are as written.{' '}
        <button
          type="button"
          onClick={onReset}
          className="border-0 bg-transparent p-0 font-semibold text-brand underline"
        >
          Back to the recipe's amounts
        </button>
      </p>
      {pans.length ? (
        <ul className="m-0 flex list-none flex-col gap-1 p-0">
          {pans.map((p) => (
            <li key={p} className="flex gap-1.5">
              <Lightbulb className="mt-0.5 size-4 shrink-0" aria-hidden />
              Pan: {p}
            </li>
          ))}
        </ul>
      ) : null}
      {shown ? (
        shown.length ? (
          <ul aria-label="Tips for this batch" className="m-0 flex list-none flex-col gap-1 p-0">
            {shown.map((t) => (
              <li key={`${t.step}-${t.text}`} className="flex gap-1.5">
                <Sparkles className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>
                  {t.step ? <b>Step {t.step}: </b> : null}
                  {t.text}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="m-0 text-ink-muted">Nothing else needs to change for this batch.</p>
        )
      ) : recipeId && steps.length ? (
        <div>
          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void ask()}>
            <Sparkles aria-hidden />
            {busy ? 'Thinking…' : 'Tips for this batch'}
          </Button>
        </div>
      ) : null}
    </section>
  )
}

/** "1¾ tsp salt, ground": a scaled line as text for the assistant. */
function lineText(l: ScaledLine): string {
  const amount = amountOf(l)
  return [amount, l.name || l.raw].filter(Boolean).join(' ') + (l.note ? `, ${l.note}` : '')
}
