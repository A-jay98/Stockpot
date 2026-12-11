import {
  Check,
  ChevronRight,
  Keyboard,
  List as ListIcon,
  PencilLine,
  Receipt,
  Refrigerator,
  ScanBarcode,
} from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Button, List, ListItem, Segmented, Sheet, SheetClose, SheetContent } from '../../ui'
import { useAddToList } from '../shopping/useAddToList'
import type { AddSheetState, AddTarget } from './context'
import { ItemAutocomplete } from './ItemAutocomplete'

type Props = {
  state: AddSheetState
  onTargetChange: (target: AddTarget) => void
  onOpenChange: (open: boolean) => void
}

const targetName = { list: 'List', kitchen: 'Kitchen' } as const

/**
 * The + sheet: title, List/Kitchen toggle, and the body for the chosen target. It stays open
 * after each add so several things go in quickly.
 *
 * Wave 1 (ux-1) body: List = one item with {@link ItemAutocomplete}; Kitchen = the existing
 * capture flows. ux-3 fills in Kitchen one-item add, quick adds, paste mode and the ways row.
 */
export function AddSheet({ state, onTargetChange, onOpenChange }: Props) {
  const { open, target } = state
  const [added, setAdded] = useState<string[]>([])
  // A fresh sheet starts with an empty "Added" line.
  useEffect(() => {
    if (open) setAdded([])
  }, [open])

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title="Add"
        className="md:min-h-[420px]"
        footer={
          <SheetClose asChild>
            <Button variant="secondary" className="flex-1">
              Done
            </Button>
          </SheetClose>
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
        {target === 'list' ? (
          <ListBody onAdded={(name) => setAdded((a) => [...a, name])} />
        ) : (
          <KitchenBody onNavigate={() => onOpenChange(false)} />
        )}
        {target === 'list' && added.length > 0 && (
          <p role="status" className="t-body-sm m-0 flex items-center gap-1.5 text-fresh">
            <Check className="size-4 shrink-0" aria-hidden />
            <span className="truncate">
              Added to {targetName[target]}: {added.slice(-3).join(', ')}
            </span>
          </p>
        )}
      </SheetContent>
    </Sheet>
  )
}

function ListBody({ onAdded }: { onAdded: (name: string) => void }) {
  const addToList = useAddToList()
  return (
    <ItemAutocomplete
      placeholder="Type an item"
      autoFocus
      onPick={(item) => {
        if (addToList(item)?.added) onAdded(item.name)
      }}
      onSubmitText={(item) => {
        if (addToList(item)?.added) onAdded(item.name)
      }}
    />
  )
}

const kitchenWays = [
  {
    to: '/capture',
    icon: Keyboard,
    title: 'Type or say a list',
    subtitle: 'Checked once, then put away',
  },
  { to: '/capture?tab=scan', icon: ScanBarcode, title: 'Scan barcodes', subtitle: 'Packaged food' },
  {
    to: '/capture?tab=receipt',
    icon: Receipt,
    title: 'Receipt photo',
    subtitle: 'A whole shop at once',
  },
  {
    to: '/capture/manual',
    icon: PencilLine,
    title: 'Type it in full',
    subtitle: 'Place, amount and expiry',
  },
]

function KitchenBody({ onNavigate }: { onNavigate: () => void }) {
  return (
    <List aria-label="Ways to add">
      {kitchenWays.map(({ to, icon: Icon, title, subtitle }) => (
        <ListItem
          key={to}
          asChild
          leading={<Icon />}
          title={title}
          subtitle={subtitle}
          trailing={<ChevronRight className="size-4 text-ink-muted" aria-hidden />}
        >
          <Link to={to} onClick={onNavigate} />
        </ListItem>
      ))}
    </List>
  )
}
