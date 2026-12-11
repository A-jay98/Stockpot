import { ArrowLeft, ListPlus, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button, cn, Sheet, SheetContent, Textarea, toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { KNOWN_PAIRS, splitItems } from '../capture/text/parse'
import { useIngredients } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import type { PickedItem } from '../catalog/ProductPicker'
import { formatQty, type Index, search } from '../catalog/suggest'
import { useSuggestIndex } from '../catalog/useSuggest'
import type { AddResult } from './useAddToList'

/** One pasted line: what was typed, and what it matched (if anything confidently). */
export type PastedLine = {
  raw: string
  typed: PickedItem
  match?: PickedItem
}

const cap = (s: string) => (s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s)

/**
 * Reads a pasted list once it's in: one item per line or comma, each matched with the
 * autocomplete's engine. Only a confident top hit counts, and it keeps its own name ("tooth" →
 * Toothpaste), so a partial word never becomes a learned name for it.
 */
export function readList(text: string, index: Index, pairs: Iterable<string> = KNOWN_PAIRS) {
  return splitItems(text, pairs).flatMap((raw): PastedLine[] => {
    const { parsed, suggestions } = search(index, raw)
    if (!parsed.tokens.length) return []
    const flags = {
      ...(parsed.unit ? { unitTyped: true } : {}),
      ...(parsed.storeId ? { storeTyped: true, storeIds: [parsed.storeId] } : {}),
    }
    const typed: PickedItem = {
      name: cap(parsed.text || raw.trim()),
      storeIds: parsed.storeId ? [parsed.storeId] : [],
      ...(parsed.qty ? { qty: parsed.qty } : {}),
      ...(parsed.unit ? { unit: parsed.unit } : {}),
      ...flags,
    }
    const top = suggestions[0]
    if (!top?.confident) return [{ raw, typed }]
    return [{ raw, typed, match: { ...top.item, ...flags } }]
  })
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  onAdd: (picked: PickedItem) => AddResult | undefined
}

/**
 * Paste or type a whole list: no suggestions while typing; "Match items" reads it, shows what
 * each line matched (tap to keep a line as typed, or drop it), then adds them all.
 */
export function PasteList({ open, onOpenChange, onAdd }: Props) {
  const [text, setText] = useState('')
  const [lines, setLines] = useState<PastedLine[] | null>(null)
  const [asTyped, setAsTyped] = useState<ReadonlySet<number>>(new Set())
  const index = useSuggestIndex()
  const ingredients = useIngredients()
  const icons = useIconLookup()

  const pairs = useMemo(
    () => [
      ...KNOWN_PAIRS,
      ...ingredients.flatMap((i) =>
        [i.name, i.plural ?? '', ...i.aliases].filter((n) => / and /i.test(n)),
      ),
    ],
    [ingredients],
  )

  const reset = () => {
    setText('')
    setLines(null)
    setAsTyped(new Set())
  }
  const close = (o: boolean) => {
    onOpenChange(o)
    if (!o) reset()
  }
  const pickOf = (l: PastedLine, i: number) => (l.match && !asTyped.has(i) ? l.match : l.typed)

  const addAll = () => {
    if (!lines) return
    // The same thing twice in one paste goes on once.
    const seen = new Set<string>()
    let n = 0
    lines.forEach((l, i) => {
      const p = pickOf(l, i)
      const key = p.productId ?? p.name.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      if (onAdd(p)?.added) n++
    })
    if (n) toast({ title: `Added ${n} ${n === 1 ? 'item' : 'items'}` })
    close(false)
  }

  return (
    <Sheet open={open} onOpenChange={close}>
      <SheetContent title="Add a list">
        {lines === null ? (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault()
              setLines(readList(text, index, pairs))
              setAsTyped(new Set())
            }}
          >
            <Textarea
              aria-label="List"
              placeholder={'Milk\n2 kg rice\nToothpaste, bananas'}
              autoComplete="off"
              autoCapitalize="sentences"
              rows={8}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <p className="t-body-sm m-0 text-ink-muted">
              One item per line or separated by commas. You can check the matches before they’re
              added.
            </p>
            <Button type="submit" disabled={!text.trim()}>
              Match items
            </Button>
          </form>
        ) : (
          <div className="flex flex-col gap-3">
            {lines.length === 0 ? (
              <p className="t-body m-0 text-ink-muted">No items in that list.</p>
            ) : (
              <ul
                aria-label="Items to add"
                className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border"
              >
                {lines.map((l, i) => {
                  const p = pickOf(l, i)
                  const matched = p === l.match
                  const renamed =
                    !!l.match && l.match.name.toLowerCase() !== l.typed.name.toLowerCase()
                  const icon = foodIconFor(
                    { ingredientId: p.ingredientId, categoryId: p.categoryId },
                    icons,
                  )
                  const qty = formatQty(p.qty, p.unit)
                  return (
                    // biome-ignore lint/suspicious/noArrayIndexKey: lines are fixed once read
                    <li key={i} className="flex items-center gap-3 px-2.5 py-2">
                      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2">
                        <FoodIcon k={icon} size={20} />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="truncate font-semibold">
                          {p.name}
                          {qty ? (
                            <span className="font-normal text-ink-muted"> · {qty}</span>
                          ) : null}
                        </span>
                        {renamed && (
                          <span className="t-body-sm truncate text-ink-muted">
                            {matched
                              ? `You wrote “${l.typed.name}”`
                              : `Instead of ${l.match?.name}`}
                          </span>
                        )}
                        {!l.match && <span className="t-body-sm text-ink-muted">New item</span>}
                      </span>
                      {renamed && (
                        <Button
                          variant="ghost"
                          size="sm"
                          className={cn('shrink-0', !matched && 'text-brand')}
                          onClick={() =>
                            setAsTyped((prev) => {
                              const next = new Set(prev)
                              if (next.has(i)) next.delete(i)
                              else next.add(i)
                              return next
                            })
                          }
                        >
                          {matched ? 'Keep as typed' : 'Use match'}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Remove ${p.name}`}
                        onClick={() => {
                          setLines(lines.filter((_, j) => j !== i))
                          // Indexes after the removed line shift down by one.
                          setAsTyped(
                            new Set(
                              [...asTyped].filter((j) => j !== i).map((j) => (j > i ? j - 1 : j)),
                            ),
                          )
                        }}
                      >
                        <X />
                      </Button>
                    </li>
                  )
                })}
              </ul>
            )}
            <div className="flex gap-2.5">
              <Button variant="secondary" className="flex-1" onClick={() => setLines(null)}>
                <ArrowLeft aria-hidden />
                Edit list
              </Button>
              <Button className="flex-1" disabled={lines.length === 0} onClick={addAll}>
                <ListPlus aria-hidden />
                Add {lines.length} {lines.length === 1 ? 'item' : 'items'}
              </Button>
            </div>
          </div>
        )}
      </SheetContent>
    </Sheet>
  )
}
