import { Scissors } from 'lucide-react'
import { dispatch } from '../../../offline/outbox'
import type { CaptureLine } from '../../../offline/replica'
import { Button } from '../../../ui'

/** "Split into 4 portions" for a big meat or fish pack, until it is taken. */
export function SplitSuggestion({ line }: { line: CaptureLine }) {
  const n = line.split?.suggested ?? 0
  if (n < 2 || (line.split?.parts ?? 1) > 1) return null
  return (
    <Button
      size="sm"
      variant="secondary"
      onClick={() =>
        void dispatch('capture.line.update', {
          id: line.id,
          split: { parts: n, locationId: line.split?.location_id ?? null },
        })
      }
    >
      <Scissors aria-hidden />
      Split into {n} portions
    </Button>
  )
}
