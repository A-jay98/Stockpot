import { BarcodeTiles } from '../../../admin/BarcodeTiles'

/**
 * Admin → Capture: captures by status, receipt log, OCR (m3-3) and barcode lookups (m3-2). Until
 * m3-3 routes this page, Admin → Catalog shows the barcode tiles too: drop them there then.
 */
export function CaptureAdmin() {
  return (
    <div className="flex flex-col gap-4">
      <BarcodeTiles />
      <p className="t-body-sm m-0 text-ink-muted">Receipt stats arrive with receipt reading.</p>
    </div>
  )
}
