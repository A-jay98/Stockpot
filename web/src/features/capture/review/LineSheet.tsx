import { CalendarDays } from 'lucide-react'
import { useState } from 'react'
import { dispatch } from '../../../offline/outbox'
import type { CaptureLine, Location, Product } from '../../../offline/replica'
import { Button, Field, Input, Segmented, Sheet, SheetContent, Switch } from '../../../ui'
import { ProductPicker } from '../../catalog/ProductPicker'
import { addDays, today } from '../../inventory/dates'
import '../commands'
import type { PlanEntry } from '../plan'
import { SplitBlock } from './SplitBlock'

const UNITS = [
  'ea',
  'g',
  'kg',
  'ml',
  'l',
  'lb',
  'oz',
  'pack',
  'bag',
  'can',
  'jar',
  'bottle',
  'box',
  'bunch',
  'head',
]

type Props = {
  line: CaptureLine | null
  entry?: PlanEntry
  product?: Product
  locations: Location[]
  onClose: () => void
}

/** Big packs of meat or fish suggest 500 g portions. */
export function suggestedParts(qty: string | null, unit: string | null): number {
  const kg = unit === 'kg' ? Number(qty) : unit === 'g' ? Number(qty) / 1000 : Number.NaN
  return Number.isFinite(kg) && kg >= 1 ? Math.min(50, Math.max(2, Math.round(kg / 0.5))) : 2
}

/** Fix one line: product, amount, where, best before, split, skip. Every edit syncs at once. */
export function LineSheet({ line, entry, product, locations, onClose }: Props) {
  return (
    <Sheet open={!!line} onOpenChange={(o) => !o && onClose()}>
      {line && (
        <Body
          key={line.id}
          line={line}
          entry={entry}
          product={product}
          locations={locations}
          onClose={onClose}
        />
      )}
    </Sheet>
  )
}

function Body({ line, entry, product, locations, onClose }: Props & { line: CaptureLine }) {
  const [qty, setQty] = useState(line.qty ?? '')
  const update = (fields: Omit<Parameters<typeof dispatch<'capture.line.update'>>[1], 'id'>) =>
    void dispatch('capture.line.update', { id: line.id, ...fields })
  const now = today()
  const picks: [string, string | null][] = [
    ['Estimate', null],
    ['+3 days', addDays(now, 3)],
    ['+2 wks', addDays(now, 14)],
  ]
  const skipped = line.state === 'skipped'
  const freezer = locations.find((l) => l.kind === 'freezer')
  return (
    <SheetContent
      title={product?.name ?? line.name ?? 'Name this line'}
      description={<span className="font-mono text-[12.5px]">{line.raw}</span>}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => {
              update({ state: skipped ? 'proposed' : 'skipped' })
              onClose()
            }}
          >
            {skipped ? 'Include' : 'Skip line'}
          </Button>
          <Button className="flex-1" onClick={onClose}>
            Done
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink-muted">What is it?</span>
        <ProductPicker
          context="inventory"
          onPick={(it) =>
            it.productId
              ? update({ productId: it.productId, ingredientId: it.ingredientId ?? null })
              : update({ productId: null, name: it.name, ingredientId: it.ingredientId ?? null })
          }
        />
      </div>
      <Segmented
        aria-label="Amount"
        value={line.amountKind}
        onValueChange={(v) => update({ amountKind: v })}
        options={[
          { value: 'exact', label: 'Amount' },
          { value: 'portions', label: 'Portions' },
          { value: 'level', label: 'Rough level' },
        ]}
      />
      {line.amountKind !== 'level' && (
        <div className="flex gap-2">
          <Field label={line.amountKind === 'portions' ? 'Portions' : 'Quantity'}>
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                onBlur={() => {
                  const v = qty.trim()
                  if (v !== (line.qty ?? '') && (v === '' || /^\d+(\.\d+)?$/.test(v)))
                    update({ qty: v || null })
                }}
              />
            )}
          </Field>
          {line.amountKind === 'exact' && (
            <Field label="Unit">
              {(p) => (
                <select
                  {...p}
                  className="h-11 rounded-md border border-border bg-surface px-3"
                  value={line.unit ?? ''}
                  onChange={(e) => update({ unit: e.target.value || null })}
                >
                  <option value="">usual</option>
                  {UNITS.map((u) => (
                    <option key={u} value={u}>
                      {u}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
          <Field label="How many">
            {(p) => (
              <Input
                {...p}
                type="number"
                min={1}
                max={100}
                value={line.count}
                onChange={(e) => {
                  const n = Number.parseInt(e.target.value, 10)
                  if (n >= 1 && n <= 100) update({ count: n })
                }}
              />
            )}
          </Field>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink-muted">Where</span>
        <Segmented
          aria-label="Where"
          value={entry?.locationId ?? line.locationId ?? ''}
          onValueChange={(v) => update({ locationId: v })}
          options={locations.map((l) => ({ value: l.id, label: l.name }))}
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-[13px] font-semibold text-ink-muted">Best before</span>
        <div className="flex flex-wrap gap-1.5">
          {picks.map(([label, date]) => (
            <Button
              key={label}
              size="sm"
              variant={line.expiresOn === date ? 'primary' : 'secondary'}
              aria-pressed={line.expiresOn === date}
              onClick={() => update({ expiresOn: date, expiryKind: date ? 'best_before' : null })}
            >
              {label}
            </Button>
          ))}
          <label className="inline-flex h-8 items-center gap-1.5 rounded-[8px] bg-surface-2 px-3 text-[13px] font-semibold">
            <CalendarDays className="size-4" aria-hidden />
            <input
              type="date"
              aria-label="Pick a date"
              className="bg-transparent"
              value={line.expiresOn ?? ''}
              onChange={(e) =>
                update({
                  expiresOn: e.target.value || null,
                  expiryKind: e.target.value ? 'best_before' : null,
                })
              }
            />
          </label>
        </div>
      </div>
      {line.amountKind !== 'level' && (
        <div className="flex items-center justify-between gap-3">
          <span className="font-semibold">Split into portions</span>
          <Switch
            aria-label="Split into portions"
            checked={!!line.split && line.split.parts > 1}
            onCheckedChange={(on) =>
              update({
                split: on
                  ? { parts: suggestedParts(line.qty, line.unit), locationId: freezer?.id ?? null }
                  : null,
              })
            }
          />
        </div>
      )}
      {line.split && line.split.parts > 1 && line.amountKind !== 'level' && (
        <SplitBlock
          className="m-0"
          line={line}
          entry={entry}
          product={product}
          locations={locations}
        />
      )}
    </SheetContent>
  )
}
