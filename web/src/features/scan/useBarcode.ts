import { useQuery } from '@tanstack/react-query'
import { useLiveQuery } from 'dexie-react-hooks'
import { useMemo } from 'react'
import { api, unwrap } from '../../api/client'
import type { components } from '../../api/schema'
import { BarcodeError, type Code, lookupable, type ParseError, parseCode } from '../../lib/gs1'
import { db } from '../../offline/db'
import type { Product } from '../../offline/replica'
import { useOnline } from '../../pwa/useOnline'
import './commands' // registers the link reducers

export type BarcodeLookup = components['schemas']['BarcodeLookup']

export type Scan = { raw: string; format?: string }

export type BarcodeState =
  | { status: 'idle' }
  | { status: 'invalid'; error: ParseError }
  /** The household linked this code: from the replica (offline, instant) or the server. */
  | {
      status: 'known'
      code: Code
      product: Pick<Product, 'id' | 'name' | 'brand'>
      linkId?: string
    }
  | { status: 'loading'; code: Code }
  /** A product database knows it: name it from the suggestion. */
  | { status: 'found'; code: Code; lookup: BarcodeLookup }
  /** Nobody knows it (or we can't ask now): the user names it. */
  | {
      status: 'unknown'
      code: Code
      reason: 'offline' | 'not_found' | 'store_label' | 'other' | 'error'
    }

type Parsed = { code: Code } | { error: ParseError } | undefined

function parse(scan: Scan | null): Parsed {
  if (!scan) return undefined
  try {
    return { code: parseCode(scan.raw, scan.format ?? '') }
  } catch (e) {
    return { error: e instanceof BarcodeError ? e.code : 'invalid' }
  }
}

/** Household memory for a key, from the replica. undefined while reading. */
async function remembered(key: string) {
  const links = await db.product_barcode.where('code').equals(key).toArray()
  for (const l of links) {
    const product = await db.product.get(l.productId)
    if (product) return { link: l, product }
  }
  return null
}

/**
 * What a scanned code is. The replica answers first, so known codes work
 * offline and instantly; otherwise the server looks the code up (cache,
 * the online product databases) when online.
 */
export function useBarcode(scan: Scan | null): BarcodeState {
  const online = useOnline()
  const parsed = useMemo(() => parse(scan), [scan])
  const code = parsed && 'code' in parsed ? parsed.code : undefined
  // useLiveQuery keeps the previous answer until the new key's query resolves: tag answers with
  // their key, so a new code reads as "still loading" rather than "not remembered".
  const answer = useLiveQuery(
    async () => ({ key: code?.key, hit: code ? await remembered(code.key) : null }),
    [code?.key],
    undefined,
  )
  const memory = answer && answer.key === code?.key ? answer.hit : undefined
  const ask = !!code && memory === null && lookupable(code) && online
  const query = useQuery({
    queryKey: ['barcode', code?.key],
    enabled: ask,
    staleTime: 10 * 60 * 1000,
    retry: false,
    queryFn: () =>
      unwrap(
        api.GET('/v1/barcodes/{code}', {
          params: { path: { code: code?.gtin ?? code?.key ?? '' } },
        }),
      ),
  })

  if (!parsed) return { status: 'idle' }
  if ('error' in parsed) return { status: 'invalid', error: parsed.error }
  const c = parsed.code
  if (memory === undefined) return { status: 'loading', code: c }
  if (memory) return { status: 'known', code: c, product: memory.product, linkId: memory.link.id }
  if (c.kind === 'variable') return { status: 'unknown', code: c, reason: 'store_label' }
  if (!lookupable(c)) return { status: 'unknown', code: c, reason: 'other' }
  if (!online) return { status: 'unknown', code: c, reason: 'offline' }
  if (query.isPending) return { status: 'loading', code: c }
  if (query.isError) return { status: 'unknown', code: c, reason: 'error' }
  const l = query.data
  if (l.householdProduct)
    return {
      status: 'known',
      code: c,
      product: { ...l.householdProduct, brand: l.householdProduct.brand ?? null },
    }
  if (l.status === 'found' && l.suggestion) return { status: 'found', code: c, lookup: l }
  return { status: 'unknown', code: c, reason: l.status === 'error' ? 'error' : 'not_found' }
}
