import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { Store } from '../../offline/replica'

/** The phone's time zone ("America/Toronto"): tells the logo search which region's chain it is. */
export const phoneRegion = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

/** Adds a store after the household's others and returns its id. */
export function addStore(name: string, stores: Pick<Store, 'sort'>[]): string {
  const id = uuidv7()
  void dispatch('catalog.store.create', {
    id,
    name,
    sort: (stores.at(-1)?.sort ?? 0) + 10,
    region: phoneRegion(),
  })
  return id
}
