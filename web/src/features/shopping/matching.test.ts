import { describe, expect, it } from 'vitest'
import fixture from '../../../../internal/publicapi/testdata/matching.json'
import type { Product, ProductStat } from '../../offline/replica'
import { usualPick } from '../catalog/suggest'
import { productNamed } from './items'

// The public API adds to the List by the same rules (internal/publicapi/match.go). What useAddToList
// decides itself (defaults, duplicates) can't run outside React: internal/publicapi/list_test.go
// mirrors the cases of shopping.test.tsx, addStore.test.tsx and add/paste.test.ts. Keep them alike.

const products = fixture.products as Product[]

describe('the product a name means (shared with the public API)', () => {
  for (const c of fixture.names)
    it(c.name, () => expect(productNamed(products, c.name)?.id ?? null).toBe(c.product))
})

type Usual = {
  note: string
  defaultQty?: string
  defaultUnit?: string
  defaultStore?: string
  stats?: { store: string | null; last: string; qty: string; unit: string }[]
  want: { store?: string; qty?: string; unit?: string }
}

describe('what is usual for a product (shared with the public API)', () => {
  for (const c of fixture.usual as Usual[])
    it(c.note, () => {
      const product = {
        id: 'p',
        name: 'P',
        defaultQty: c.defaultQty ?? null,
        defaultUnit: c.defaultUnit ?? null,
        defaultStoreId: c.defaultStore ?? null,
      } as Product
      const stats = (c.stats ?? []).map(
        (s) =>
          ({
            productId: 'p',
            storeId: s.store,
            timesBought: 1,
            lastBoughtAt: s.last,
            typicalQty: s.qty,
            typicalUnit: s.unit,
          }) as ProductStat,
      )
      const { storeIds, qty, unit } = usualPick(product, stats)
      expect({ store: storeIds[0], qty, unit }).toEqual({
        store: c.want.store,
        qty: c.want.qty,
        unit: c.want.unit,
      })
    })
})
