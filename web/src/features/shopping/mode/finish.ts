import type { Location } from '../../../offline/replica'
import type { Row } from '../items'

/** One destination of Finish trip: a spot and the cart items going there. */
export type SpotGroup = { location: Location; rows: Row[] }

/**
 * The cart grouped by where each item goes (architecture-ux-aplus §8): the household's spots in
 * their own order, empty ones left out. An item whose spot is unknown (gone, or none yet) goes to
 * the first spot, as the server would put it.
 */
export function groupBySpot(
  rows: Row[],
  spotOf: (r: Row) => string,
  locations: Location[],
): SpotGroup[] {
  if (locations.length === 0) return []
  const known = new Set(locations.map((l) => l.id))
  const by = new Map<string, Row[]>()
  for (const r of rows) {
    const id = known.has(spotOf(r)) ? spotOf(r) : (locations[0]?.id ?? '')
    by.set(id, [...(by.get(id) ?? []), r])
  }
  return locations.flatMap((l) => {
    const rs = by.get(l.id)
    return rs?.length ? [{ location: l, rows: rs }] : []
  })
}

/** The next spot when a spot chip is tapped: they cycle in the household's order. */
export function nextSpot(locations: Location[], current: string): string {
  const i = locations.findIndex((l) => l.id === current)
  return locations[(i + 1) % locations.length]?.id ?? current
}

/** "$2.49" from cents. */
export const money = (cents: number) => `$${(cents / 100).toFixed(2)}`
