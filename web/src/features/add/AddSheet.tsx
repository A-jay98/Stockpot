import { List as ListIcon, Refrigerator } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Button, Segmented, Sheet, SheetClose, SheetContent } from '../../ui'
import { Tip } from '../onboarding'
import type { AddMode, AddSheetState, AddTarget, ListView } from './context'
import { OneItem } from './OneItem'
import { PasteMode } from './PasteMode'

type Props = {
  state: AddSheetState
  listView: ListView | null
  onTargetChange: (target: AddTarget) => void
  onModeChange: (mode: AddMode) => void
  onOpenChange: (open: boolean) => void
}

/**
 * The + sheet (architecture-ux-aplus §2): a List/Kitchen toggle (defaulting from where it was
 * opened), then one item with autocomplete, or a pasted list that is only read on Review. One
 * item mode stays open after each add so several things go in quickly.
 */
export function AddSheet({ state, listView, onTargetChange, onModeChange, onOpenChange }: Props) {
  const { open, target, mode } = state
  const [added, setAdded] = useState<string[]>([])
  // Dictating several things moves them into the paste box.
  const [pasteSeed, setPasteSeed] = useState('')
  // A fresh sheet starts with an empty "Added" line and an empty paste box.
  useEffect(() => {
    if (open) {
      setAdded([])
      setPasteSeed('')
    }
  }, [open])
  const close = () => onOpenChange(false)

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title={mode === 'paste' ? 'Paste a list' : 'Add'}
        className="md:min-h-[420px]"
        footer={
          mode === 'one' ? (
            <SheetClose asChild>
              <Button variant="secondary" className="flex-1">
                Done
              </Button>
            </SheetClose>
          ) : undefined
        }
      >
        <Segmented<AddTarget>
          aria-label="Add to"
          value={target}
          onValueChange={onTargetChange}
          options={[
            {
              value: 'list',
              label: (
                <>
                  <ListIcon className="size-4" aria-hidden />
                  To List
                </>
              ),
            },
            {
              value: 'kitchen',
              label: (
                <>
                  <Refrigerator className="size-4" aria-hidden />
                  To Kitchen
                </>
              ),
            },
          ]}
        />
        {mode === 'one' ? (
          <>
            <Tip id="tip.add.sheet" />
            <OneItem
              target={target}
              listView={listView}
              added={added}
              onAdded={(name) => setAdded((a) => [...a, name])}
              onPaste={(text = '') => {
                setPasteSeed(text)
                onModeChange('paste')
              }}
              onLeave={close}
            />
          </>
        ) : (
          <PasteMode
            target={target}
            listView={listView}
            initialText={pasteSeed}
            onOneItem={() => onModeChange('one')}
            onDone={close}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}
