import { ScanBarcode } from 'lucide-react'
import { useAdminBarcodes } from './barcodes-api'
import { ErrorNote, Tile } from './ui'

const pct = (n: number, of: number) => (of > 0 ? `${Math.round((n / of) * 100)}%` : '–')

/** Barcode lookups over 7 days: hit rate (memory + Open Food Facts) and OFF usage. */
export function BarcodeTiles() {
  const { data: b, error } = useAdminBarcodes()
  if (error) return <ErrorNote error={error} />
  if (!b) return null
  const offAsked = b.off + b.cache
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-3">
      <Tile
        icon={ScanBarcode}
        label="Barcode hit rate"
        value={pct(b.found, b.lookups)}
        tone={b.lookups === 0 ? undefined : b.found / b.lookups >= 0.6 ? 'fresh' : 'soon'}
        detail={`${b.lookups} scans in 7 days · ${b.memory} known to the household`}
      />
      <Tile
        icon={ScanBarcode}
        label="Open Food Facts"
        value={String(b.offCalls24h)}
        tone={b.errors > 0 ? 'soon' : undefined}
        detail={`calls in 24 h · ${pct(b.cache, offAsked)} from cache · ${b.notFound} unknown, ${b.errors} errors (7 days)`}
      />
      <Tile
        icon={ScanBarcode}
        label="Cached products"
        value={String(b.cached)}
        detail="codes Open Food Facts answered"
      />
    </div>
  )
}
