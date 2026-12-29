import { normalize, SCORE_TYPO, tokenScore, words } from '../catalog/suggest/text'

const SKIP = new Set(['and', 'with', 'the', 'for', 'from', 'style'])
const significant = (s: string) => words(normalize(s)).filter((w) => w.length > 2 && !SKIP.has(w))

/**
 * Recipes that go by a meal's name: at least half of its words are in the title, the most first.
 */
export function byName<T extends { title: string }>(name: string, recipes: T[], limit = 5): T[] {
  const tokens = significant(name)
  if (tokens.length === 0) return []
  return recipes
    .map((r) => {
      const title = significant(r.title)
      const hits = tokens.filter((t) => title.some((w) => tokenScore(t, w) >= SCORE_TYPO)).length
      return { r, hits }
    })
    .filter((x) => x.hits >= Math.ceil(tokens.length / 2))
    .sort((a, b) => b.hits - a.hits || a.r.title.localeCompare(b.r.title))
    .slice(0, limit)
    .map((x) => x.r)
}
