import { useState } from 'react'
import { Sheet, SheetContent } from '../../ui'
import { ItemAutocomplete } from '../add/ItemAutocomplete'
import type { PickedItem } from '../catalog/picked'
import { ReportSheet } from '../reports/ReportSheet'

/**
 * More → Report a problem: pick the item first, then the usual per-item report (wrong unit,
 * match or icon). Only the household's own items can be reported; a report names one.
 */
export function ReportProblemSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [item, setItem] = useState<{ id: string; name: string } | null>(null)
  const [hint, setHint] = useState('')
  const close = () => {
    setItem(null)
    setHint('')
    onClose()
  }
  const pick = (p: PickedItem) => {
    if (p.productId) setItem({ id: p.productId, name: p.name })
    else setHint(`“${p.name}” isn’t one of your items yet. Pick something you’ve added before.`)
  }
  if (item)
    return (
      <ReportSheet open source="product" subjectId={item.id} title={item.name} onClose={close} />
    )
  return (
    <Sheet open={open} onOpenChange={(o) => !o && close()}>
      {open && (
        <SheetContent
          title="Report a problem"
          description="Which item looks wrong? Its unit, match or icon can be fixed for everyone."
        >
          <ItemAutocomplete
            autoFocus
            label="Item to report"
            placeholder="Find the item"
            onPick={pick}
            onSubmitText={pick}
          />
          {hint && (
            <p role="status" className="t-body-sm m-0 text-ink-muted">
              {hint}
            </p>
          )}
        </SheetContent>
      )}
    </Sheet>
  )
}
