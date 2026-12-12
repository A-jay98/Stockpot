import { ArrowRight, Check, Plus } from 'lucide-react'
import { useMemo, useState } from 'react'
import { dispatch } from '../../offline/outbox'
import { Badge, Button, cn, Textarea, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { KNOWN_PAIRS, splitItems } from '../capture/text/parse'
import { useIngredients, useProducts } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import { formatQty } from '../catalog/suggest'
import { useSuggestIndex } from '../catalog/useSuggest'
import { today } from '../inventory/dates'
import { levelLabel } from '../inventory/status'
import { useAddToList } from '../shopping/useAddToList'
import { type AddTarget, targetName } from './context'
import { type PasteRow, reviewPaste, rowPick } from './paste'
import { undoKitchenAdd, useAddToKitchen } from './useAddToKitchen'

type Props = {
  target: AddTarget
  initialText?: string
  onOneItem: () => void
  /** Everything was added: the sheet closes. */
  onDone: () => void
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

/**
 * Paste a list: a plain textarea with no hints or matching while typing. "Review N items" reads it
 * (rule-based, on the phone) and shows each line as Known item, → its match, or New item; tapping
 * a match turns it into a new item named as typed. "Add N to …" adds them all, with Undo.
 */
export function PasteMode({ target, initialText = '', onOneItem, onDone }: Props) {
  const [text, setText] = useState(initialText)
  const [rows, setRows] = useState<PasteRow[] | null>(null)
  const [asNew, setAsNew] = useState<ReadonlySet<number>>(new Set())
  const index = useSuggestIndex()
  const products = useProducts()
  const ingredients = useIngredients()
  const icons = useIconLookup()
  const addToList = useAddToList()
  const addToKitchen = useAddToKitchen()
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const ingredientById = useMemo(() => new Map(ingredients.map((i) => [i.id, i])), [ingredients])

  // Ingredient names with "and" in them are one item ("salt and pepper").
  const pairs = useMemo(
    () => [
      ...KNOWN_PAIRS,
      ...ingredients.flatMap((i) =>
        [i.name, i.plural ?? '', ...i.aliases].filter((n) => / and /i.test(n)),
      ),
    ],
    [ingredients],
  )
  // Counting lines is not matching: nothing is looked up until Review.
  const count = useMemo(() => splitItems(text, pairs).filter((s) => s.trim()).length, [text, pairs])

  const review = () => {
    setRows(reviewPaste(text, index, productById, ingredientById, today(), pairs))
    setAsNew(new Set())
  }

  const addAll = () => {
    if (!rows) return
    if (target === 'list') {
      // The same thing twice in one paste goes on once.
      const seen = new Set<string>()
      const ids: string[] = []
      for (const [i, row] of rows.entries()) {
        const p = rowPick(row, asNew.has(i))
        const key = p.productId ?? p.ingredientId ?? p.name.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        const r = addToList(p)
        if (r?.added) ids.push(r.itemId)
      }
      if (ids.length)
        toast({
          title: `Added ${ids.length} to List`,
          tone: 'success',
          action: {
            label: 'Undo',
            onClick: () => {
              for (const id of ids) void dispatch('shopping.item.delete', { id })
            },
          },
        })
    } else {
      const ids: string[] = []
      for (const [i, row] of rows.entries()) {
        const { item } = row
        const r = addToKitchen(rowPick(row, asNew.has(i)), {
          ...(item.level ? { level: item.level } : {}),
          ...(item.expiresOn
            ? { expiresOn: item.expiresOn, expiryKind: item.expiryKind ?? 'best_before' }
            : {}),
          ...(item.location ? { location: item.location } : {}),
        })
        if (r) ids.push(r.stockId)
      }
      if (ids.length)
        toast({
          title: `Added ${ids.length} to Kitchen`,
          tone: 'success',
          action: { label: 'Undo', onClick: () => ids.forEach(undoKitchenAdd) },
        })
      else toast({ title: 'Add a place to your kitchen first (Settings → Places).', tone: 'error' })
    }
    onDone()
  }

  if (!rows)
    return (
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (count) review()
        }}
      >
        <label htmlFor="paste-list" className="t-body-sm text-ink-muted">
          One per line, or separated by commas. Nothing is matched until you tap Review.
        </label>
        <Textarea
          id="paste-list"
          placeholder={'toothpaste\n2 onions\noat milk'}
          autoComplete="off"
          autoCapitalize="sentences"
          autoFocus
          rows={7}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex gap-2.5">
          <Button variant="ghost" onClick={onOneItem}>
            One item
          </Button>
          <Button type="submit" className="flex-1" disabled={!count}>
            {count ? `Review ${plural(count, 'item')}` : 'Review'}
          </Button>
        </div>
      </form>
    )

  return (
    <div className="flex flex-col gap-3">
      <p className="t-body-sm m-0 text-ink-muted">
        Check before adding. Tap a match to switch it to a new item.
      </p>
      <ul
        aria-label="Items to add"
        className="m-0 list-none rounded-lg border border-border bg-surface p-0 py-1 [&>li+li]:border-t [&>li+li]:border-border"
      >
        {rows.map((row, i) => {
          const flipped = asNew.has(i)
          const p = rowPick(row, flipped)
          const product = p.productId ? productById.get(p.productId) : undefined
          const icon = foodIconFor(product ?? { ingredientId: p.ingredientId }, icons)
          const amount = row.item.level ? levelLabel[row.item.level] : formatQty(p.qty, p.unit)
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: rows are fixed once reviewed
            <li key={i} className="flex items-center gap-3 px-2.5 py-2">
              <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2">
                <FoodIcon k={icon} size={20} />
              </span>
              <span className="min-w-0 flex-1 truncate font-semibold">
                {row.typed}
                {amount ? <span className="font-normal text-ink-muted"> · {amount}</span> : null}
              </span>
              {row.status === 'match' ? (
                <button
                  type="button"
                  aria-pressed={flipped}
                  aria-label={
                    flipped
                      ? `${row.typed}: new item. Tap to use ${row.matchName}`
                      : `${row.typed}: matched to ${row.matchName}. Tap to add as a new item`
                  }
                  className="shrink-0 cursor-pointer border-0 bg-transparent p-0"
                  onClick={() =>
                    setAsNew((prev) => {
                      const next = new Set(prev)
                      if (next.has(i)) next.delete(i)
                      else next.add(i)
                      return next
                    })
                  }
                >
                  {flipped ? (
                    <NewBadge />
                  ) : (
                    <Badge tone="fresh" className="max-w-[10rem]">
                      <ArrowRight aria-hidden />
                      <span className="truncate">{row.matchName}</span>
                    </Badge>
                  )}
                </button>
              ) : row.status === 'known' ? (
                <Badge tone="fresh" className="shrink-0">
                  <Check aria-hidden />
                  Known item
                </Badge>
              ) : (
                <NewBadge className="shrink-0" />
              )}
            </li>
          )
        })}
      </ul>
      <div className="flex gap-2.5">
        <Button variant="ghost" onClick={() => setRows(null)}>
          Edit text
        </Button>
        <Button className="flex-1" disabled={rows.length === 0} onClick={addAll}>
          Add {rows.length} to {targetName[target]}
        </Button>
      </div>
    </div>
  )
}

function NewBadge({ className }: { className?: string }) {
  return (
    <Badge tone="soon" className={cn(className)}>
      <Plus aria-hidden />
      New item
    </Badge>
  )
}
