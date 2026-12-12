import { Check, List as ListIcon, Receipt, ScanBarcode } from 'lucide-react'
import { type ComponentType, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { useVoiceAvailable } from '../capture/text/api'
import { splitItems } from '../capture/text/parse'
import { VoiceButton } from '../capture/text/VoiceButton'
import { useProductStats, useProducts } from '../catalog/hooks'
import { foodIconFor, useIconLookup } from '../catalog/icons'
import type { PickedItem } from '../catalog/picked'
import { usualPick } from '../catalog/suggest'
import { useShoppingItems, useShoppingLists } from '../shopping/hooks'
import { toRows } from '../shopping/items'
import { ScanToAdd } from '../shopping/ScanToAdd'
import { useAddToList } from '../shopping/useAddToList'
import { type AddTarget, targetName } from './context'
import { ItemAutocomplete } from './ItemAutocomplete'
import { boughtLately, oftenBought } from './quick'
import { useAddToKitchen } from './useAddToKitchen'

type Props = {
  target: AddTarget
  /** Names added since the sheet opened, newest last. */
  added: string[]
  onAdded: (name: string) => void
  /** Switch to Paste a list, optionally with text already in the box (dictation). */
  onPaste: (text?: string) => void
  /** The sheet closes because another screen takes over (scanning to Kitchen, receipt). */
  onLeave: () => void
}

/**
 * One item mode: the autocomplete field (mic and scan inside it), "Added to …" after each add,
 * quick adds while the field is empty, and the other ways in. A suggestion adds that product by
 * its own name; Enter adds exactly what was typed. Nothing here writes an alias.
 */
export function OneItem({ target, added, onAdded, onPaste, onLeave }: Props) {
  const navigate = useNavigate()
  const voice = useVoiceAvailable()
  const lists = useShoppingLists()
  const listItems = useShoppingItems(lists[0]?.id)
  const products = useProducts()
  const stats = useProductStats()
  const icons = useIconLookup()
  const addToList = useAddToList()
  const addToKitchen = useAddToKitchen()
  const [query, setQuery] = useState('')
  // Dictation of one item fills the field: a new key remounts it with that text.
  const [seed, setSeed] = useState({ key: 0, text: '' })
  const [scanning, setScanning] = useState(false)

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const rows = useMemo(() => toRows(listItems, productById), [listItems, productById])
  const quick = useMemo(
    () =>
      target === 'list' ? oftenBought(products, stats, listItems) : boughtLately(products, stats),
    [target, products, stats, listItems],
  )

  const add = (picked: PickedItem, opts?: { scanned?: boolean }): string | undefined => {
    if (target === 'list') {
      const r = addToList(picked, opts)
      if (r?.added) onAdded(picked.name)
      return r?.productId
    }
    const r = addToKitchen(picked)
    if (r) onAdded(r.name)
    else toast({ title: 'Add a place to your kitchen first (Settings → Places).', tone: 'error' })
    return r?.productId
  }

  const dictated = (text: string) => {
    const items = splitItems(text).filter((s) => s.trim())
    if (items.length > 1) return onPaste(text)
    setSeed((s) => ({ key: s.key + 1, text: items[0] ?? text }))
    setQuery(items[0] ?? text)
  }

  const scan = () => {
    if (target === 'list') return setScanning(true)
    onLeave()
    void navigate('/capture?tab=scan')
  }

  const ways: { label: string; icon: ComponentType<{ className?: string }>; run: () => void }[] = [
    { label: 'Scan barcode', icon: ScanBarcode, run: scan },
    { label: 'Paste a list', icon: ListIcon, run: () => onPaste() },
    {
      label: 'Receipt photo',
      icon: Receipt,
      run: () => {
        onLeave()
        void navigate('/capture?tab=receipt')
      },
    },
  ]
  const fieldButton =
    'grid size-9 shrink-0 place-items-center rounded-full border-0 bg-transparent text-ink-muted hover:bg-surface-2 [&_svg]:size-5'

  return (
    <>
      <ItemAutocomplete
        key={seed.key}
        defaultQuery={seed.text}
        placeholder="Type an item"
        autoFocus
        onQueryChange={setQuery}
        onPick={(item) => add(item)}
        onSubmitText={(item) => add(item)}
        actions={
          <span className="flex items-center pr-1">
            {voice && <VoiceButton compact onText={dictated} />}
            <button
              type="button"
              aria-label="Scan a barcode"
              className={fieldButton}
              onClick={scan}
            >
              <ScanBarcode aria-hidden />
            </button>
          </span>
        }
      />
      {added.length > 0 && (
        <p role="status" className="t-body-sm m-0 flex items-center gap-1.5 text-fresh">
          <Check className="size-4 shrink-0" aria-hidden />
          <span className="truncate">
            Added to {targetName[target]}: {added.slice(-3).join(', ')}
          </span>
        </p>
      )}
      {!query.trim() && quick.length > 0 && (
        <section aria-labelledby="quick-adds" className="flex flex-col gap-2">
          <h3 id="quick-adds" className="t-label m-0 text-ink-muted">
            {target === 'list' ? 'You often buy' : 'Bought lately'}
          </h3>
          <div className="flex flex-wrap gap-2">
            {quick.map((p) => (
              <button
                key={p.id}
                type="button"
                className="inline-flex h-9 items-center gap-1.5 rounded-full border-0 bg-surface px-3 text-[14px] font-semibold text-ink shadow-card hover:bg-surface-2"
                onClick={() =>
                  add(
                    usualPick(
                      p,
                      stats.filter((s) => s.productId === p.id),
                    ),
                  )
                }
              >
                <FoodIcon k={foodIconFor(p, icons)} size={16} />
                {p.name}
              </button>
            ))}
          </div>
        </section>
      )}
      <div className="grid grid-cols-3 gap-2">
        {ways.map(({ label, icon: Icon, run }) => (
          <button
            key={label}
            type="button"
            className="flex flex-col items-center gap-1.5 rounded-lg border-0 bg-surface px-2 py-3 text-[13px] font-semibold text-ink shadow-card hover:bg-surface-2"
            onClick={run}
          >
            <Icon className="size-5 text-brand" aria-hidden />
            {label}
          </button>
        ))}
      </div>
      {target === 'list' && (
        <ScanToAdd
          open={scanning}
          onOpenChange={setScanning}
          rows={rows}
          onAdd={(p) => add(p, { scanned: true })}
        />
      )}
    </>
  )
}
