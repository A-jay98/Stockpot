import { COOK_TONIGHT_HAVE, type RankedRecipe, URGENT } from './rank'

/** How many lines may be missing for "Missing a couple". */
export const MISSING_A_COUPLE = 2

/** What the Cook tab shows, in order (architecture-ux-aplus §6). */
export type CookSections = {
  /** The hero: what to cook tonight; undefined when nothing fits. */
  tonight?: RankedRecipe
  /** How many recipes "Another" cycles through (1 = no Another). */
  tonightChoices: number
  /** Saved recipes with nothing missing, what's going off first. */
  ready: RankedRecipe[]
  /** Saved recipes missing one or two things. */
  missing: RankedRecipe[]
  /** One unsaved AI idea for what's left. */
  idea?: RankedRecipe
}

const topUrgency = (r: RankedRecipe) => r.soon[0]?.urgency ?? 0
const complete = (r: RankedRecipe) => r.required > 0 && r.missing === 0

/**
 * Hero candidates, best first: recipes with ≥ 70% in stock that use something urgent (the old
 * "Cook tonight"), then any recipe you can make right now.
 */
export function tonightChoices(ranked: RankedRecipe[]): RankedRecipe[] {
  const urgent = ranked.filter(
    (r) =>
      r.required > 0 &&
      r.have / r.required >= COOK_TONIGHT_HAVE &&
      r.soon.some((s) => s.urgency >= URGENT),
  )
  const seen = new Set(urgent.map((r) => r.recipe.id))
  return [...urgent, ...ranked.filter((r) => complete(r) && !seen.has(r.recipe.id))]
}

/**
 * Splits the ranked recipes (rankRecipes order) into the Cook tab's sections. `another` counts taps
 * on "Another" and cycles the hero. A recipe shows in one section only; ideas only as the idea.
 */
export function cookSections(
  ranked: RankedRecipe[],
  another = 0,
  limits = { ready: 5, missing: 3 },
): CookSections {
  const choices = tonightChoices(ranked)
  const tonight = choices.length ? choices[another % choices.length] : undefined
  const rest = ranked.filter((r) => r !== tonight)
  const saved = rest.filter((r) => r.recipe.saved)
  const ready = saved
    .filter(complete)
    .sort((a, b) => topUrgency(b) - topUrgency(a) || b.score - a.score)
    .slice(0, limits.ready)
  const missing = saved
    .filter((r) => r.required > 0 && r.missing > 0 && r.missing <= MISSING_A_COUPLE)
    .slice(0, limits.missing)
  const idea = rest.find((r) => !r.recipe.saved && r.recipe.sourceKind === 'idea')
  return { tonight, tonightChoices: choices.length, ready, missing, idea }
}
