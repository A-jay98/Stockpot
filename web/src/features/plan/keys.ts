import { v5 } from 'uuid'

/**
 * What makes two typed meal names the same meal: NFKC, lowercase, trimmed, single spaces.
 * Also the `n:` part of a plan key.
 */
export const mealKey = (name: string): string =>
  name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

/** The id of a household's meal with this name, so two offline phones create the same row. */
export const mealId = (householdId: string, name: string): string =>
  v5(`meal:${mealKey(name)}`, householdId)
