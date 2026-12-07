import type { components } from '../../api/schema'

export type BarcodeProvider = components['schemas']['BarcodeProvider']

/** The database a barcode answer came from, as people know it. */
export const providerName: Record<BarcodeProvider, string> = {
  off: 'Open Food Facts',
  obf: 'Open Beauty Facts',
  opff: 'Open Pet Food Facts',
  opf: 'Open Products Facts',
  upcitemdb: 'UPCitemdb',
}

/** "From Open Products Facts", or a generic line when the provider is unknown. */
export const fromProvider = (p: BarcodeProvider | null | undefined) =>
  p ? `From ${providerName[p]}` : 'From a product database'
