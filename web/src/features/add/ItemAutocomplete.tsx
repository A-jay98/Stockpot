import { CornerDownLeft, Plus } from 'lucide-react'
import { type KeyboardEvent, type ReactNode, useMemo, useState } from 'react'
import { cn, Input } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { useStores } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import type { PickedItem } from '../catalog/picked'
import { formatQty, type Suggestion, search } from '../catalog/suggest'
import { useSuggestIndex } from '../catalog/useSuggest'

export type ItemAutocompleteProps = {
  /** A suggestion was chosen: the household product or catalog ingredient, by its own name. */
  onPick: (item: PickedItem) => void
  /**
   * Enter without a confident match, or the "New item" row: exactly what was typed, with any
   * leading amount ("2 kg") and `@store` parsed off. Never carries a product or ingredient id.
   */
  onSubmitText: (item: PickedItem) => void
  placeholder?: string
  /** Accessible name of the input. */
  label?: string
  autoFocus?: boolean
  /** Small icon buttons inside the field, after the input (paste a list, scan, mic). */
  actions?: ReactNode
  /** Text the field starts with (dictation fills it); remount with a new `key` to refill. */
  defaultQuery?: string
  /** The text in the field changed (the sheet hides its quick adds once something is typed). */
  onQueryChange?: (query: string) => void
}

/**
 * The one add-an-item field (architecture-ux-aplus §2): a search over the household's products
 * and the ingredient catalog, ranked by frecency and typo-tolerant, with an inline ghost
 * completion and a last row "New item, exactly as typed".
 *
 * It never writes anything itself, and nothing it reports should be learned as an alias: a
 * suggestion keeps its own name ("tooth" picked as Toothpaste is Toothpaste), so a partial or
 * fuzzy word never becomes a learned name. Callers decide where the item goes.
 */
export function ItemAutocomplete({
  onPick,
  onSubmitText,
  placeholder = 'Add an item',
  label = 'Item name',
  autoFocus,
  actions,
  defaultQuery = '',
  onQueryChange,
}: ItemAutocompleteProps) {
  const [query, setQueryState] = useState(defaultQuery)
  const setQuery = (q: string) => {
    setQueryState(q)
    onQueryChange?.(q)
  }
  const [active, setActive] = useState(0)
  const index = useSuggestIndex()
  const stores = useStores()
  const icons = useIconLookup()
  const storeName = useMemo(() => new Map(stores.map((s) => [s.id, s.name])), [stores])

  const { suggestions, parsed } = useMemo(() => search(index, query), [index, query])
  const top = suggestions[0]
  const ghost = top?.ghost
  const typed = parsed.text || query.trim()
  const showRows = query.trim() !== '' && parsed.tokens.length > 0
  // Typed in full already: the "New item" row would only add a duplicate.
  const exact = suggestions.some((s) => s.entry.name.toLowerCase() === typed.toLowerCase())

  const flags = () => ({
    ...(parsed.qty ? { qtyTyped: true } : {}),
    ...(parsed.unit ? { unitTyped: true } : {}),
    ...(parsed.storeId ? { storeTyped: true, storeIds: [parsed.storeId] } : {}),
  })
  const reset = () => {
    setQuery('')
    setActive(0)
  }
  const pick = (s: Suggestion) => {
    onPick({ ...s.item, ...flags() })
    reset()
  }
  const submitText = () => {
    onSubmitText({
      name: typed,
      asTyped: true,
      storeIds: parsed.storeId ? [parsed.storeId] : [],
      ...(parsed.qty ? { qty: parsed.qty } : {}),
      ...(parsed.unit ? { unit: parsed.unit } : {}),
      ...flags(),
    })
    reset()
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (suggestions.length === 0) return
      e.preventDefault()
      const n = suggestions.length
      setActive((a) => (e.key === 'ArrowDown' ? (a + 1) % n : (a - 1 + n) % n))
      return
    }
    const atEnd = e.currentTarget.selectionStart === query.length
    if ((e.key === 'Tab' || e.key === 'ArrowRight') && ghost && top && atEnd) {
      e.preventDefault()
      pick(top)
      return
    }
    if (e.key !== 'Enter') return
    e.preventDefault()
    if (!showRows) return
    const chosen = suggestions[active]
    // The top row is only taken for granted when the match is confident; a lower row was chosen.
    if (chosen && (active > 0 || chosen.confident)) pick(chosen)
    else submitText()
  }

  const name = (s: Suggestion) =>
    s.entry.brand ? `${s.entry.name} · ${s.entry.brand}` : s.entry.name
  const detail = (s: Suggestion) => {
    const sid = s.item.storeIds[0]
    return [sid ? storeName.get(sid) : undefined, formatQty(s.item.qty, s.item.unit)]
      .filter(Boolean)
      .join(' · ')
  }
  const row =
    'flex w-full items-center gap-3 rounded-md border-0 bg-transparent px-2.5 py-2 text-left text-ink hover:bg-surface-2'

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1 rounded-md bg-surface">
        <div className="relative min-w-0 flex-1">
          {ghost && (
            <div className="pointer-events-none absolute inset-0 flex items-center overflow-hidden border border-transparent px-3 text-base whitespace-pre">
              <span className="invisible">{query}</span>
              <button
                type="button"
                tabIndex={-1}
                aria-label="Accept completion"
                className="pointer-events-auto cursor-pointer border-0 bg-transparent p-0 text-ink-muted"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => top && pick(top)}
              >
                {ghost}
              </button>
            </div>
          )}
          <Input
            aria-label={label}
            placeholder={placeholder}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            enterKeyHint="done"
            autoFocus={autoFocus}
            className="relative bg-transparent"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value)
              setActive(0)
            }}
            onKeyDown={onKeyDown}
          />
        </div>
        {actions}
      </div>
      {showRows && (
        <ul
          aria-label="Suggestions"
          className="m-0 list-none rounded-lg bg-surface p-1 shadow-card"
        >
          {suggestions.map((s, i) => (
            <li key={s.entry.key}>
              <button
                type="button"
                className={cn(row, i === active && 'bg-brand-soft hover:bg-brand-soft')}
                onClick={() => pick(s)}
              >
                <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2">
                  <FoodIcon k={foodIconFor(s.entry, icons)} size={20} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-semibold">{name(s)}</span>
                  {detail(s) && (
                    <span className="t-body-sm truncate text-ink-muted">{detail(s)}</span>
                  )}
                </span>
                {s.entry.kind === 'ingredient' && (
                  <span className="t-body-sm text-ink-muted">new</span>
                )}
                {i === active && s.confident && (
                  <CornerDownLeft aria-hidden className="size-4 shrink-0 text-brand" />
                )}
              </button>
            </li>
          ))}
          {!exact && (
            <li>
              <button type="button" className={row} onClick={submitText}>
                <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-surface-2 text-ink-muted">
                  <Plus aria-hidden className="size-5" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate font-semibold">{typed}</span>
                  <span className="t-body-sm truncate text-ink-muted">
                    New item, exactly as typed
                  </span>
                </span>
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  )
}
