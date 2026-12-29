import type { CatalogueItem } from '../../recipes/catalogue'
import { suits } from './suits'

/** The All recipes dinners worth loading for "Plan it for me": most in the Kitchen first. */
export function shortlist(
  catalogue: CatalogueItem[],
  saved: ReadonlySet<string>,
  limit = 4,
): CatalogueItem[] {
  const share = (r: CatalogueItem) => r.have / Math.max(r.total, 1)
  return catalogue
    .filter((r) => !saved.has(r.pageUrl) && suits(r, 'dinner'))
    .sort((a, b) => share(b) - share(a) || b.have - a.have || a.title.localeCompare(b.title))
    .slice(0, limit)
}
