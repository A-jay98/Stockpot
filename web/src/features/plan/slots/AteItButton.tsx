import { useLiveQuery } from 'dexie-react-hooks'
import { useState } from 'react'
import { v7 } from 'uuid'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { PlanSlot } from '../../../offline/replica'
import { Button, toast } from '../../../ui'
import '../../inventory/commands'
import '../commands'
import { ateIt, portionsToEat } from '../ateIt'

/** "Ate it" on a leftover night (`cookEntryId`) or a freezer note (`entryId`). */
export function AteItButton({
  entryId,
  cookEntryId,
  date,
  slot,
}: {
  entryId?: string
  cookEntryId?: string
  date: string
  slot: PlanSlot
}) {
  const [busy, setBusy] = useState(false)
  const meal = useLiveQuery(
    () => portionsToEat(db, { entryId, cookEntryId }),
    [entryId, cookEntryId],
  )
  if (!meal) return null

  async function eat() {
    setBusy(true)
    try {
      const done = await ateIt(dispatch, meal as NonNullable<typeof meal>, { date, slot }, v7)
      toast({
        title: `${done.portions} ${done.portions === 1 ? 'portion' : 'portions'} off the Kitchen.`,
        tone: 'success',
        duration: 10000,
        action: { label: 'Undo', onClick: () => void done.undo() },
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <Button variant="secondary" size="sm" disabled={busy} onClick={() => void eat()}>
      Ate it
    </Button>
  )
}
