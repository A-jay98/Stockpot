import { Check } from 'lucide-react'
import { useState } from 'react'
import { Link } from 'react-router'
import { rat } from '../../lib/units'
import { dispatch } from '../../offline/outbox'
import type { Product } from '../../offline/replica'
import { Button, Field, Input, Sheet, SheetContent, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { useProducts } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { boughtAt, money } from './logic'
import { type Price, parseMoney } from './prices'

const units = ['', 'ea', 'g', 'kg', 'lb', 'oz', 'ml', 'l', 'pack', 'bag', 'can', 'jar', 'bottle']
const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** Look at one price and fix it: what was paid, the size, which item it is, or leave it out. */
export function PriceSheet({
  price,
  storeName,
  onClose,
}: {
  price: Price | null
  storeName: (p: Price) => string
  onClose: () => void
}) {
  return (
    <Sheet open={!!price} onOpenChange={(o) => !o && onClose()}>
      {price && (
        <Body key={price.line.id} price={price} store={storeName(price)} onClose={onClose} />
      )}
    </Sheet>
  )
}

function Body({ price, store, onClose }: { price: Price; store: string; onClose: () => void }) {
  const { line, capture, product, size } = price
  const name = product?.name ?? line.name ?? line.raw
  const was = {
    paid: price.cents != null ? (price.cents / 100).toFixed(2) : '',
    count: String(line.count),
    qty: size ? String(Number(size.qty)) : '',
    unit: size?.unit ?? '',
  }
  const [form, setForm] = useState(was)
  const [moving, setMoving] = useState(false)
  const set = (p: Partial<typeof was>) => setForm((f) => ({ ...f, ...p }))
  const paid = parseMoney(form.paid)
  const count = /^\d{1,3}$/.test(form.count) ? Number(form.count) : 0
  const qty = form.qty.trim().replace(',', '.')
  const sized = qty !== '' && form.unit !== ''
  const badPaid = form.paid !== was.paid && paid === null
  const badCount = count < 1 || count > 100
  const badSize = sized ? !((rat(qty)?.n ?? 0n) > 0n) : qty !== '' || form.unit !== ''

  const fix = (p: object, title: string) => {
    void dispatch('capture.price.fix', { id: line.id, ...p })
    toast({ title, tone: 'success' })
    onClose()
  }
  const save = () => {
    const changed = {
      ...(form.paid !== was.paid && paid !== null ? { paidCents: paid } : {}),
      ...(form.count !== was.count ? { count } : {}),
      ...(form.qty !== was.qty || form.unit !== was.unit
        ? { qty: sized ? qty : null, unit: sized ? form.unit : null }
        : {}),
      // Looked at and saved: right, however odd.
      ...(price.status === 'check' ? { state: 'ok' as const } : {}),
    }
    if (Object.keys(changed).length) fix(changed, 'Price fixed')
    else onClose()
  }

  if (moving)
    return (
      <SheetContent title="Which item is it?" description={`${line.raw || name}, ${store}`}>
        <MoveTo
          not={line.productId}
          onPick={(p) => fix({ productId: p.id, state: null }, `Moved to ${p.name}`)}
        />
      </SheetContent>
    )
  return (
    <SheetContent
      title={name}
      description={`${store}, ${day(boughtAt(capture))}`}
      footer={
        <Button block onClick={save} disabled={badPaid || badCount || badSize}>
          <Check aria-hidden />
          {price.status === 'check' ? 'It’s right, use this price' : 'Save'}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {price.status === 'check' && (
          <p className="t-body-sm m-0 rounded-md bg-soon-bg px-3 py-2.5 text-soon">
            This is far from what you usually pay, so it may have been read wrong. It isn’t counted
            until you check it.
          </p>
        )}
        {line.raw && (
          <p className="m-0 font-mono text-[12.5px] text-ink-muted">
            {line.raw}
            {price.off > 0 &&
              `, ${money((price.cents ?? 0) + price.off)} less ${money(price.off)} off`}
          </p>
        )}
        <div className="grid grid-cols-2 gap-3">
          <Field
            label="Paid"
            hint={count > 1 ? `For all ${count}` : undefined}
            error={badPaid ? 'Type an amount, like 5.49' : undefined}
          >
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                className="tabular"
                value={form.paid}
                onChange={(e) => set({ paid: e.target.value })}
              />
            )}
          </Field>
          <Field label="How many" error={badCount ? '1 to 100' : undefined}>
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                className="tabular"
                value={form.count}
                onChange={(e) => set({ count: e.target.value })}
              />
            )}
          </Field>
          <Field
            label="Size of one"
            hint={price.guessed ? 'Not printed, so it’s the size you had before' : undefined}
            error={badSize ? 'Give an amount and a unit' : undefined}
          >
            {(p) => (
              <Input
                {...p}
                inputMode="decimal"
                className="tabular"
                value={form.qty}
                onChange={(e) => set({ qty: e.target.value })}
              />
            )}
          </Field>
          <Field label="Unit">
            {(p) => (
              <select
                {...p}
                className="rounded-md border border-border bg-surface px-3 py-[11px] text-base"
                value={form.unit}
                onChange={(e) => set({ unit: e.target.value })}
              >
                {[...new Set([...units, was.unit])].map((u) => (
                  <option key={u} value={u}>
                    {u || '—'}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => setMoving(true)}>
            This isn’t {name}
          </Button>
          {price.status === 'out' ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => fix({ state: 'ok' }, 'Price is back')}
            >
              Count it again
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => fix({ state: 'out' }, 'Price left out')}
            >
              Leave it out
            </Button>
          )}
        </div>
        <Link to={`/captures/${capture.id}`} className="self-start font-semibold text-brand">
          Open the receipt
        </Link>
      </div>
    </SheetContent>
  )
}

/** The household's items by name, to move a price to. */
function MoveTo({ not, onPick }: { not: string | null; onPick: (p: Product) => void }) {
  const products = useProducts()
  const icons = useIconLookup()
  const [q, setQ] = useState('')
  const words = q.toLowerCase().split(/\s+/).filter(Boolean)
  const hits = products
    .filter((p) => {
      const text = `${p.name} ${p.brand ?? ''}`.toLowerCase()
      return p.id !== not && !p.recipeId && !p.mealId && words.every((w) => text.includes(w))
    })
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 8)
  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label="Search your items"
        placeholder="Search your items"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {words.length > 0 && !hits.length && (
        <p className="t-body-sm m-0 px-1 text-ink-muted">None of your items has that name.</p>
      )}
      <ul className="m-0 flex list-none flex-col p-0">
        {(words.length ? hits : []).map((p) => (
          <li key={p.id}>
            <button
              type="button"
              className="flex w-full items-center gap-3 rounded-md border-0 bg-transparent px-2 py-2.5 text-left text-ink hover:bg-surface-2"
              onClick={() => onPick(p)}
            >
              <FoodIcon k={foodIconFor(p, icons)} size={22} />
              <span className="font-semibold">{p.name}</span>
              {p.brand && <span className="text-[13px] text-ink-muted">{p.brand}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
