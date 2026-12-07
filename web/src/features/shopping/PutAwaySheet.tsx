import { useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { dispatch } from '../../offline/outbox'
import type { Location, Product } from '../../offline/replica'
import { Button, Input, Sheet, SheetContent, Switch } from '../../ui'
import { useNoExpiry } from '../inventory/foodRules'
import { homeLocation, usePlaceContext } from '../inventory/place'
import { productPick, type Row } from './items'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  rows: Row[]
  products: Product[]
  locations: Location[]
  /** The store being shopped at (the active filter), so purchases teach the right store. */
  storeId?: string | null
}

/**
 * "Move N checked to inventory": a spot and an optional expiry per item. The spot starts where
 * this user put the product last time, else where it usually goes (rice: pantry, also for a
 * product only linked to rice). Expiry starts from the best before picked while scanning it in the
 * store; things that don't expire (detergent) start as "No expiry". Leaving the date empty lets
 * the server estimate it from the food's shelf life.
 */
export function PutAwaySheet({ open, onOpenChange, rows, products, locations, storeId }: Props) {
  const [loc, setLoc] = useState<Record<string, string>>({})
  const [expiry, setExpiry] = useState<Record<string, string>>({})
  const [keeps, setKeeps] = useState<Record<string, boolean>>({})
  const places = usePlaceContext()
  const keepers = useNoExpiry(rows.map((r) => r.product))

  const spotOf = (r: Row) =>
    loc[r.id] ?? (places ? homeLocation(r.product, places) : locations[0])?.id ?? ''
  const keepsOf = (r: Row) =>
    keeps[r.id] ?? (!r.expiresOn && !!r.product && !!keepers?.has(r.product.id))

  const confirm = async () => {
    for (const r of rows) {
      const none = keepsOf(r)
      // The date as shown: picked here, else the best before saved while scanning ('' = cleared).
      const date = none ? '' : (expiry[r.id] ?? r.expiresOn ?? '')
      // Cleared here: forget the saved one too, or the server falls back to it.
      if (!date && r.expiresOn)
        await dispatch('shopping.item.update', { id: r.id, expiresOn: null })
      // The spot as shown; the server remembers it as this user's pick for next time.
      const locationId = spotOf(r)
      await dispatch('shopping.item.check', {
        id: r.id,
        ...(storeId ? { storeId } : {}),
        ...productPick(r, products, uuidv7),
        inventory: {
          stockItemId: uuidv7(),
          ...(locationId ? { locationId } : {}),
          ...(date ? { expiresOn: date } : {}),
          ...(none
            ? { expiryKind: 'none' as const }
            : !date && r.product && keepers?.has(r.product.id)
              ? { expiryKind: 'estimated' as const } // switched off against the rules
              : {}),
        },
      })
    }
    // Only the items just moved leave the list; one the server rejects stays visible.
    for (const r of rows) await dispatch('shopping.item.delete', { id: r.id })
    onOpenChange(false)
  }

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        title={`Move ${rows.length} to inventory`}
        description="Pick where each goes. Expiry is guessed from the food unless you set it."
        footer={
          <Button block onClick={confirm} disabled={rows.length === 0 || !places || !keepers}>
            Add to inventory
          </Button>
        }
      >
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {rows.map((r) => {
            const none = keepsOf(r)
            return (
              <li key={r.id} className="flex flex-col gap-2 rounded-lg bg-surface p-3 shadow-card">
                <span className="font-semibold">{r.title}</span>
                <div className="flex gap-2">
                  <select
                    aria-label={`Location for ${r.title}`}
                    className="min-w-0 flex-1 rounded-md border border-border bg-surface px-3 py-2 text-base"
                    value={spotOf(r)}
                    onChange={(e) => setLoc({ ...loc, [r.id]: e.target.value })}
                  >
                    {locations.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                  {none ? (
                    <span className="flex min-w-0 flex-1 items-center rounded-md border border-border border-dashed px-3 py-2 text-base text-ink-muted">
                      No expiry
                    </span>
                  ) : (
                    <Input
                      type="date"
                      aria-label={`Expiry for ${r.title}`}
                      className="min-w-0 flex-1"
                      value={expiry[r.id] ?? r.expiresOn ?? ''}
                      onChange={(e) => setExpiry({ ...expiry, [r.id]: e.target.value })}
                    />
                  )}
                </div>
                <div className="flex items-center justify-between gap-3 text-ink-muted text-sm">
                  <span>Doesn't expire</span>
                  <Switch
                    aria-label={`${r.title} doesn't expire`}
                    checked={none}
                    onCheckedChange={(on) => setKeeps({ ...keeps, [r.id]: on })}
                  />
                </div>
              </li>
            )
          })}
        </ul>
      </SheetContent>
    </Sheet>
  )
}
