import type { RecipeLine, RecipeStep } from '../../offline/replica'

/**
 * Recipe scaling that cooks would do by hand, not a plain multiply:
 * - salt, spices and leavening grow (and shrink) less than the batch; garlic, ginger and chili a
 *   little less;
 * - amounts land on measures you can use: ¼ tsp steps, ½ tbsp, ¼/⅓ cup, round grams, kg past 1000 g,
 *   and spoons move between tsp, tbsp and cup;
 * - eggs, cloves and cans stay whole (½ an onion or ½ a can is fine when small);
 * - lines without an amount ("salt to taste", "a pinch of saffron") stay as written.
 * Times, temperatures and pan sizes are never rewritten: `panHints` offers a size and the LLM
 * (scale tips) handles what rules can't.
 */

export type ScaleKind = 'linear' | 'seasoning' | 'leavening' | 'aromatic'

/** A scaled line: the amount and unit to show, and how it got there. */
export type ScaledLine = RecipeLine & {
  /** Scaled less than the batch (seasoning, leavening, aromatics). */
  gentle?: boolean
  /** Rounded more than 10% off the exact amount, so the UI marks it "about". */
  rounded?: boolean
}

// Exponents for factor^e. Doubling: seasoning ×1.68, leavening ×1.74, aromatics ×1.87.
const EXPONENT: Record<ScaleKind, number> = {
  linear: 1,
  seasoning: 0.75,
  leavening: 0.8,
  aromatic: 0.9,
}

const LEAVENING = /\b(baking powder|baking soda|bicarbonate|bicarb|yeast|cream of tartar)\b/
const AROMATIC =
  /\b(garlic|ginger|chil(?:l)?i(?:es)?|chile|jalape[nñ]os?|serranos?|habaneros?|bird'?s eye|hot sauce|harissa|sriracha|gochujang|sambal|chili paste|wasabi|horseradish)\b/
const SEASONING =
  /\b(salt|pepper|peppercorns?|cumin|paprika|turmeric|cinnamon|cayenne|saffron|cardamom|nutmeg|mace|allspice|cloves?|coriander|fennel seeds?|mustard seeds?|nigella|caraway|fenugreek|oregano|thyme|rosemary|sage|marjoram|tarragon|bay lea(?:f|ves)|curry powder|garam masala|five spice|za'?atar|sumac|advieh|spices?|seasoning|msg|bouillon|stock cubes?|soy sauce|fish sauce|vanilla|extract|star anise|chili (?:flakes|powder)|red pepper flakes)\b/
// "pepper" the vegetable, not the spice.
const PEPPER_VEG =
  /\b(bell|sweet|red|green|yellow|orange|roasted|piquillo|padr[oó]n)\s+peppers?\b|\bpeppers\b|\bcapsicum/
const EGGS = /\b(eggs?|yolks?|egg whites?)\b/

/** How a line scales, from its name (and matched ingredient slug when known). */
export function scaleKind(
  line: Pick<RecipeLine, 'name' | 'raw' | 'unit'>,
  slug?: string,
): ScaleKind {
  const text = `${line.name} ${slug?.replaceAll('-', ' ') ?? ''}`.toLowerCase()
  if (LEAVENING.test(text)) return 'leavening'
  if (/\bchili (flakes|powder)\b|red pepper flakes|cayenne/.test(text)) return 'seasoning'
  // A garlic line's unit is "clove": that's garlic, not the spice.
  if (AROMATIC.test(text) || line.unit === 'clove') return 'aromatic'
  if (SEASONING.test(text) && !PEPPER_VEG.test(text)) return 'seasoning'
  return 'linear'
}

// Metric cooking measures, as lib/units.ts: tsp 5 ml, tbsp 15 ml, cup 250 ml.
const SPOON_TSP: Record<string, number> = { tsp: 1, tbsp: 3, cup: 50 }
const METRIC: Record<string, [string, number]> = {
  g: ['mass', 1],
  kg: ['mass', 1000],
  ml: ['vol', 1],
  l: ['vol', 1000],
}
const WHOLE_ONLY = new Set(['clove', 'slice'])
const HALF_BELOW_2 = new Set(['can', 'pack', 'jar', 'bottle', 'box', 'bag'])

/** Gentle scaling is for small amounts: a brine's 50 g of salt or 2 cups of stock scale fully. */
function small(line: RecipeLine, q: number): boolean {
  const u = line.unit ?? 'ea'
  if (u === 'tsp' || u === 'tbsp' || u === 'ea' || u === 'clove' || u === '') return true
  const m = METRIC[u]
  if (m) return q * m[1] <= 30
  if (u === 'oz') return q <= 1
  return false
}

/** Scales a line by factor (2 = double); factor 1 and lines without an amount come back as is. */
export function scaleLine(line: RecipeLine, factor: number, slug?: string): ScaledLine {
  const q = line.qty ? Number(line.qty) : Number.NaN
  if (factor === 1 || !Number.isFinite(q) || q <= 0 || !(factor > 0)) return line
  const kind = scaleKind(line, slug)
  const f = kind !== 'linear' && small(line, q) ? factor ** EXPONENT[kind] : factor
  const max = line.qty_max ? Number(line.qty_max) : Number.NaN
  // A range takes the unit its upper end picks, so both ends read alike ("4–6 tbsp").
  const hi = Number.isFinite(max) && max > q ? measure(line, max * f) : null
  const lo = measure(line, q * f, hi?.unit)
  const out: ScaledLine = { ...line, qty: lo.qty, unit: lo.unit }
  delete out.qty_max
  if (hi && hi.qty !== lo.qty) out.qty_max = hi.qty
  if (f !== factor) out.gentle = true
  if (Math.abs(Number(lo.qty) * unitSize(lo.unit, line.unit) - q * f) / (q * f) > 0.1)
    out.rounded = true
  return out
}

export function scaleLines(
  lines: RecipeLine[],
  factor: number,
  slugOf?: (ingredientId: string) => string | undefined,
): ScaledLine[] {
  return lines.map((l) =>
    scaleLine(l, factor, l.ingredient_id ? slugOf?.(l.ingredient_id) : undefined),
  )
}

/** Size of `unit` in the line's original unit (for the rounding check). */
function unitSize(unit: string | undefined, orig: string | undefined): number {
  if (!unit || !orig || unit === orig) return 1
  const s = SPOON_TSP[unit]
  const so = SPOON_TSP[orig]
  if (s && so) return s / so
  const m = METRIC[unit]
  const mo = METRIC[orig]
  if (m && mo) return m[1] / mo[1]
  if (unit === 'oz' && orig === 'lb') return 1 / 16
  if (unit === 'lb' && orig === 'oz') return 16
  return 1
}

const dec = (n: number) => String(Math.round(n * 1000) / 1000)
const roundTo = (v: number, step: number) => Math.max(step, Math.round(v / step) * step)
const err = (got: number, want: number) => Math.abs(got - want) / want

/**
 * A scaled amount `v` (in the line's own unit) as a measure a cook uses. `force` keeps a range's
 * lower end in the unit its upper end chose.
 */
function measure(line: RecipeLine, v: number, force?: string): { qty: string; unit?: string } {
  const unit = line.unit
  const u = unit ?? 'ea'
  const spoon = SPOON_TSP[u]
  if (spoon) {
    const r = spoons(v * spoon, force)
    return { qty: dec(r.n), unit: r.unit }
  }
  const metric = METRIC[u]
  if (metric) {
    const base = v * metric[1]
    const [small, big] = metric[0] === 'mass' ? ['g', 'kg'] : ['ml', 'l']
    if ((force ?? (base >= 1000 ? big : small)) === big) {
      const k = base / 1000
      return { qty: dec(roundTo(k, k < 2 ? 0.05 : 0.1)), unit: big }
    }
    return { qty: dec(roundMetric(base)), unit: small }
  }
  if (u === 'oz' || u === 'lb') {
    const oz = u === 'lb' ? v * 16 : v
    if ((force ?? (oz >= 16 || (u === 'lb' && oz >= 4) ? 'lb' : 'oz')) === 'lb')
      return { qty: dec(roundTo(oz / 16, 0.25)), unit: 'lb' }
    return { qty: dec(roundTo(oz, oz < 4 ? 0.5 : 1)), unit: 'oz' }
  }
  if (u === 'fl_oz') return { qty: dec(roundTo(v, 0.5)), unit }
  // Counts: eggs, cloves and slices whole; packaged goods by the half while small; produce by
  // the half under 3 (½ onion), a quarter when tiny (¼ lemon), else whole.
  if (EGGS.test(line.name.toLowerCase()) || WHOLE_ONLY.has(u))
    return { qty: dec(Math.max(1, Math.round(v))), unit }
  if (HALF_BELOW_2.has(u)) return { qty: dec(roundTo(v, v < 2 ? 0.5 : 1)), unit }
  return { qty: dec(roundTo(v, v < 0.5 ? 0.25 : v < 3 ? 0.5 : 1)), unit }
}

function roundMetric(v: number): number {
  const step = v < 2 ? 0.25 : v < 10 ? 0.5 : v < 30 ? 1 : v < 100 ? 5 : v < 250 ? 10 : 25
  return roundTo(v, step)
}

/** Teaspoons as tsp (¼ steps, ⅛ when tiny), tbsp (½ steps) or cups (¼ or ⅓ steps). */
function spoons(t: number, force?: string): { n: number; unit: string } {
  const asTsp = { n: roundTo(t, t < 0.5 ? 0.125 : 0.25), unit: 'tsp' }
  const tb = t / 3
  const asTbsp = { n: roundTo(tb, tb < 4 ? 0.5 : 1), unit: 'tbsp' }
  const c = t / 50
  const quarter = roundTo(c, c < 4 ? 0.25 : 0.5)
  const third = roundTo(c, 1 / 3)
  const asCup = {
    n: c < 4 && err(third, c) < err(quarter, c) ? Math.round(third * 3) / 3 : quarter,
    unit: 'cup',
  }
  const off = (x: { n: number; unit: string }) => err(x.n * (SPOON_TSP[x.unit] as number), t)
  if (force) return force === 'cup' ? asCup : force === 'tbsp' ? asTbsp : asTsp
  // Whole tablespoons read better than awkward cups up to 6 tbsp (not ⅓ cup).
  if (t >= 3 && t < 20 && off(asTbsp) <= 0.02) return asTbsp
  if (t >= 12) return off(asCup) <= 0.1 ? asCup : off(asTbsp) <= 0.1 ? asTbsp : asTsp
  if (t >= 3) return off(asTbsp) <= 0.1 ? asTbsp : asTsp
  return asTsp
}

/** The factor from the recipe's portions to the wanted ones (1 when either is unknown). */
export function factorFor(base: number | null | undefined, want: number | null | undefined) {
  return base && want && base > 0 && want > 0 ? want / base : 1
}

/** Batch multipliers offered when a recipe doesn't say how many it serves. */
export const BATCHES = [0.5, 1, 1.5, 2, 3, 4]

/** "×1½" for a batch multiplier. */
export function batchLabel(x: number): string {
  const whole = Math.floor(x)
  const half = x - whole >= 0.5 ? '½' : ''
  return `×${whole || !half ? whole : ''}${half}`
}

const PAN_WORDS = /\b(pan|tin|dish|skillet|tray|sheet|mold|mould|springform|casserole)\b/i
// A size counts only right before a pan word, with up to two words between ("9-inch pie dish",
// "9x13 inch baking dish"), so "cut into 4 x 5 cm squares" isn't a pan.
const PAN = String.raw`[\s-]*(?:[a-z]+[\s-]+){0,2}?(pan|tin|dish|skillet|tray|sheet|mold|mould|springform|casserole)\b`
const UNIT = String.raw`(cm|-?inch(?:es)?|in\b|")`
const ROUND = new RegExp(String.raw`(\d+(?:\.\d+)?)\s*${UNIT}${PAN}`, 'i')
const RECT = new RegExp(
  String.raw`(\d+(?:\.\d+)?)\s*(?:x|×|by)\s*(\d+(?:\.\d+)?)\s*${UNIT}?${PAN}`,
  'i',
)

/**
 * Pan size hints for a scaled batch: the area grows with the batch, so each side grows by √factor.
 * One hint per size mentioned in the steps; nothing for factor 1.
 */
export function panHints(steps: RecipeStep[], factor: number): string[] {
  if (factor === 1) return []
  const k = Math.sqrt(factor)
  const out = new Set<string>()
  for (const s of steps) {
    const t = s.text
    if (!PAN_WORDS.test(t)) continue
    const rect = RECT.exec(t)
    if (rect) {
      const u = unitWord(rect[3])
      const a = Number(rect[1])
      const b = Number(rect[2])
      out.add(
        `${a}×${b}${u} pan → about ${side(a * k, u)}×${side(b * k, u)}${u}` +
          (factor >= 1.8 ? ', or two pans' : ''),
      )
      continue
    }
    const round = ROUND.exec(t)
    if (round) {
      const u = unitWord(round[2])
      const d = Number(round[1])
      out.add(
        `${d}${u} ${round[3]?.toLowerCase()} → about ${side(d * k, u)}${u}` +
          (factor >= 1.8 ? ', or two' : ''),
      )
    }
  }
  return [...out]
}

const unitWord = (u: string | undefined) => (!u ? '' : /cm/i.test(u) ? ' cm' : '″')
const side = (v: number, u: string) =>
  u === ' cm' ? String(Math.round(v)) : String(Math.round(v * 2) / 2)
