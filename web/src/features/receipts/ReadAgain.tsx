import { RotateCw } from 'lucide-react'
import { dispatch } from '../../offline/outbox'
import type { Capture } from '../../offline/replica'
import { Button } from '../../ui'
import { canReadAgain } from '../capture/commands'

/** Reads a stuck receipt's photos again; nothing when a new photo is needed instead. */
export function ReadAgain({ capture }: { capture: Capture }) {
  if (!canReadAgain(capture)) return null
  return (
    <Button
      size="sm"
      variant="secondary"
      className="self-start"
      onClick={() => void dispatch('capture.receipt.read', { id: capture.id })}
    >
      <RotateCw aria-hidden />
      Read it again
    </Button>
  )
}
