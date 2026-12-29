import { Check, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button } from '../../../ui'
import { useProducts } from '../../catalog/hooks'
import { ProductPicker } from '../../catalog/ProductPicker'
import type { PickedItem } from '../../catalog/picked'
import { hitPick, linkScanned } from '../../scan/linkScan'
import { Scanner } from '../../scan/Scanner'
import { hitOf, type Named } from '../../scan/scanLine'
import { type BarcodeState, type Scan, useBarcode } from '../../scan/useBarcode'
import { unitLabel } from '../status'
import type { Added } from './steps'

type Props = {
  /** The shelf being filled ("Fridge"). */
  stepTitle: string
  /** Scans added on this shelf, oldest first. */
  scans: Added[]
  /** Puts a scanned item on the shelf; returns what was added (undefined when it couldn't be). */
  onAdd: (
    picked: PickedItem,
    size: string | undefined,
  ) => (Added & { productId: string }) | undefined
  onUndo: (entry: Added) => void
  onClose: () => void
  /** Leave the camera for the search field. */
  onTypeInstead: () => void
}

const unknownText: Record<Extract<BarcodeState, { status: 'unknown' }>['reason'], string> = {
  offline: "You're offline, so it can't be looked up.",
  not_found: 'None of the product databases know this one.',
  store_label: 'A store label: name it once and every pack with this item number matches.',
  other: 'Not a product barcode we can look up.',
  error: "The lookup didn't work just now.",
}

/**
 * The continuous scanner of Fill your kitchen: every code is looked up and goes straight onto the
 * shelf, the last one shows with Undo, and the camera is ready for the next. A code nobody knows
 * asks for a name once; the link remembers it for next time.
 */
export function FillScanner({ stepTitle, scans, onAdd, onUndo, onClose, onTypeInstead }: Props) {
  const [scan, setScan] = useState<Scan | null>(null)
  const [named, setNamed] = useState<Named>()
  const [problem, setProblem] = useState<string | null>(null)
  const state = useBarcode(scan)
  const products = useProducts()
  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products])
  const hit = hitOf(state, byId, named)
  const handled = useRef<Scan | null>(null)

  // A code that resolves (known, found, or just named) is added once, then the camera goes on.
  useEffect(() => {
    if (!scan || handled.current === scan) return
    if (state.status === 'invalid') {
      handled.current = scan
      setProblem(
        `That isn't a barcode we can read${state.error === 'check_digit' ? ' (a digit is off)' : ''}.`,
      )
      setScan(null)
      return
    }
    if (!hit) return
    handled.current = scan
    // The pack size from the code or the lookup, else what the product usually comes in.
    const qty = hit.qty ?? hit.product?.defaultQty
    const unit = hit.qty ? hit.unit : hit.product?.defaultUnit
    const size = qty ? `${qty} ${unitLabel(unit ?? null) || (unit ?? '')}`.trim() : undefined
    const added = onAdd(hitPick(hit), size)
    if (added) linkScanned(state, added.productId)
    setProblem(added ? null : "Couldn't add it here.")
    setScan(null)
    setNamed(undefined)
  }, [scan, state, hit, onAdd])

  // Focus moves in on open (the close button) and back to what opened it on close.
  const closeRef = useRef<HTMLButtonElement>(null)
  const closeNow = useRef(onClose)
  closeNow.current = onClose
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeNow.current()
    }
    document.addEventListener('keydown', esc)
    return () => document.removeEventListener('keydown', esc)
  }, [])
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    closeRef.current?.focus()
    return () => {
      if (opener?.isConnected) opener.focus()
    }
  }, [])

  const last = scans[scans.length - 1]
  const naming = !!scan && !hit && state.status === 'unknown'

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Scanning into ${stepTitle}`}
      className="fixed inset-0 z-50 flex flex-col bg-[#0B0F14] text-white"
    >
      <div className="flex items-center justify-between px-4 pt-[max(20px,env(safe-area-inset-top))] pb-2">
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label="Close scanner"
          className="grid size-10 place-items-center rounded-full border-0 bg-white/15 text-white"
        >
          <X aria-hidden className="size-5" />
        </button>
        <span className="font-bold">Adding to {stepTitle}</span>
        <button
          type="button"
          onClick={onClose}
          className="h-10 rounded-full border-0 bg-white px-3.5 text-[14px] font-bold text-[#121A24]"
        >
          Done · {scans.length}
        </button>
      </div>
      <Scanner
        tone="dark"
        className="min-h-0 flex-1 px-4 pb-3"
        paused={!!scan}
        onCode={(raw, format) => {
          setNamed(undefined)
          setProblem(null)
          setScan({ raw, format })
        }}
        hint="Point at a barcode. Keep going, it scans one after another."
      />
      <section
        aria-label="Last scan"
        className="flex flex-col gap-3 rounded-t-[24px] bg-[#151C25] px-4 pt-4 pb-[max(28px,env(safe-area-inset-bottom))]"
      >
        {naming && state.status === 'unknown' ? (
          <div className="flex flex-col gap-2">
            <p className="m-0 text-[14px] text-[#C7D1DC]">
              <span className="font-mono font-semibold text-white">{state.code.display}</span>:{' '}
              {unknownText[state.reason]} What is it? Stockpot remembers it next time.
            </p>
            <ProductPicker
              context="inventory"
              autoFocus
              onPick={(it) =>
                setNamed({
                  productId: it.productId,
                  name: it.name,
                  ingredientId: it.ingredientId,
                  asTyped: it.asTyped,
                })
              }
            />
            <Button
              variant="ghost"
              className="self-start text-[#AFC2F9]"
              onClick={() => {
                handled.current = scan
                setScan(null)
              }}
            >
              Skip this one
            </Button>
          </div>
        ) : scan ? (
          <p className="m-0 text-[14px] text-[#93A1B2]" role="status">
            Looking it up…
          </p>
        ) : last ? (
          <div className="flex items-center gap-3" role="status">
            <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-[#12301F] text-[#62CC8F]">
              <Check aria-hidden className="size-5" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate font-bold">{last.name}</div>
              <div className="text-[13px] text-[#93A1B2]">
                {last.size ? `${last.size} · ` : ''}into {stepTitle}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onUndo(last)}
              className="h-10 border-0 bg-transparent px-2 font-bold text-[#AFC2F9]"
            >
              Undo
            </button>
          </div>
        ) : (
          <p className="m-0 text-[14px] text-[#93A1B2]" role="status">
            Nothing scanned on this shelf yet.
          </p>
        )}
        {problem && (
          <p className="m-0 text-[14px] text-[#FFB4A8]" role="alert">
            {problem} Try again.
          </p>
        )}
        <button
          type="button"
          onClick={onTypeInstead}
          className="h-[46px] rounded-[12px] border-0 bg-[#1D2631] text-[14px] font-bold text-[#E6ECF2]"
        >
          Type it instead
        </button>
        <p className="m-0 text-[12px] text-[#93A1B2]">
          Unknown codes ask for a name once; Stockpot remembers it.
        </p>
      </section>
    </div>
  )
}
