import { type QueryClient, useQuery } from '@tanstack/react-query'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import { normalize, SCORE_PREFIX, SCORE_TYPO, tokenScore, words } from '../catalog/suggest/text'

export type CatalogueItem = components['schemas']['DiscoverCatalogueItem']
export type CatalogueSort = 'kitchen' | 'az'

/** Every recipe from the free sources ("All recipes"): REST, online only, filtered on the device. */
const catalogueQuery = {
  queryKey: ['discover', 'all'],
  queryFn: () => unwrap(api.GET('/v1/discover/all')).then((r) => r.recipes),
}
export const useCatalogue = () => useQuery(catalogueQuery)
/** The same list outside a component, from the cache when it is there. */
export const loadCatalogue = (qc: QueryClient) => qc.ensureQueryData(catalogueQuery)

export type IndexedItem = { r: CatalogueItem; name: string[]; ingredients: string[] }

/** The words each recipe is searched by, worked out once per load rather than per keystroke. */
export const indexCatalogue = (all: CatalogueItem[]): IndexedItem[] =>
  all.map((r) => ({
    r,
    name: words(normalize([r.title, r.category, r.area, ...r.tags].join(' '))),
    ingredients: words(normalize(r.ingredients.join(' '))),
  }))

/**
 * How well a recipe matches every word. 3: in its name, cuisine or tags. 2: the same with a typo.
 * 1: some only among the ingredients. 0: no match.
 */
function rank(x: IndexedItem, tokens: string[]): number {
  let out = 3
  for (const t of tokens) {
    const name = Math.max(0, ...x.name.map((w) => tokenScore(t, w)))
    if (name >= SCORE_PREFIX) continue
    if (name >= SCORE_TYPO) out = Math.min(out, 2)
    else if (x.ingredients.some((w) => tokenScore(t, w) >= SCORE_TYPO)) out = 1
    else return 0
  }
  return out
}

const share = (r: CatalogueItem) => r.have / Math.max(r.total, 1)

export function filterCatalogue(
  all: IndexedItem[],
  { q, category, sort }: { q: string; category: string; sort: CatalogueSort },
): CatalogueItem[] {
  const tokens = words(normalize(q))
  return all
    .filter((x) => !category || x.r.category === category)
    .map((x) => ({ r: x.r, rank: rank(x, tokens) }))
    .filter((x) => x.rank > 0)
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        (sort === 'kitchen' ? share(b.r) - share(a.r) || b.r.have - a.r.have : 0) ||
        a.r.title.localeCompare(b.r.title),
    )
    .map((x) => x.r)
}

/** The sources' categories, most recipes first. */
export function categoriesOf(all: CatalogueItem[]): string[] {
  const n = new Map<string, number>()
  for (const { category: c } of all) if (c) n.set(c, (n.get(c) ?? 0) + 1)
  return [...n].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c)
}
