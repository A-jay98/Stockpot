import { useLiveQuery } from 'dexie-react-hooks'
import { Trash2 } from 'lucide-react'
import { useState } from 'react'
import { v7 as uuidv7 } from 'uuid'
import { parseCode } from '../../lib/gs1'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { Product, ProductBarcode } from '../../offline/replica'
import { Button, Sheet, SheetContent } from '../../ui'
import { Scanner } from './Scanner'
import { type Scan, useBarcode } from './useBarcode'

/** Printed form of a stored key. */
export function keyLabel(key: string): string {
  if (key.startsWith('store-local:')) return `In-store label ${key.slice('store-local:'.length)}…`
  if (!/^[0-9]{14}$/.test(key)) return key
  try {
    return parseCode(key).display
  } catch {
    return key
  }
}

/** The product's linked codes, from the replica. */
export const useProductBarcodes = (productId: string | undefined): ProductBarcode[] =>
  useLiveQuery(
    () => (productId ? db.product_barcode.where('productId').equals(productId).toArray() : []),
    [productId],
    [] as ProductBarcode[],
  )

type Props = { open: boolean; onClose: () => void; product: Pick<Product, 'id' | 'name'> }

/** Scan (or type) a code and link it to a product; lists and removes its links. */
export function LinkBarcodeSheet({ open, onClose, product }: Props) {
  const [scan, setScan] = useState<Scan | null>(null)
  const state = useBarcode(scan)
  const links = useProductBarcodes(product.id)
  const close = () => {
    setScan(null)
    onClose()
  }
  const link = async () => {
    if (state.status === 'idle' || state.status === 'invalid' || state.status === 'loading') return
    await dispatch('catalog.barcode.link', {
      id: uuidv7(),
      productId: product.id,
      code: state.code.key,
    })
    setScan(null)
  }
  const already = state.status === 'known' && state.product.id === product.id
  const elsewhere =
    state.status === 'known' && state.product.id !== product.id ? state.product : undefined
  return (
    <Sheet open={open} onOpenChange={(o) => !o && close()}>
      <SheetContent
        title="Link barcode"
        description={`Scanning this code later finds ${product.name}.`}
        footer={
          scan && (
            <Button
              className="w-full"
              disabled={state.status === 'invalid' || state.status === 'loading' || already}
              onClick={link}
            >
              {already ? 'Already linked' : elsewhere ? `Move to ${product.name}` : 'Link'}
            </Button>
          )
        }
      >
        <div className="flex flex-col gap-4 px-4 pb-4 md:px-6">
          {open && (
            <Scanner
              paused={!!scan}
              onCode={(raw, format) => setScan({ raw, format })}
              hint="Point at the product's barcode"
            />
          )}
          {scan && (
            <div className="rounded-lg bg-surface p-4 text-sm shadow-card" aria-live="polite">
              {state.status === 'invalid' ? (
                <p className="m-0 text-expired">
                  That isn't a valid barcode
                  {state.error === 'check_digit' ? ' (a digit is off)' : ''}. Try again.
                </p>
              ) : state.status === 'idle' ? null : (
                <>
                  <p className="m-0 font-mono">{state.code.display}</p>
                  {elsewhere && (
                    <p className="m-0 mt-1 text-ink-muted">Now linked to {elsewhere.name}.</p>
                  )}
                  {state.code.kind === 'variable' && (
                    <p className="m-0 mt-1 text-ink-muted">
                      A store label: any pack with this item number will match, whatever its price.
                    </p>
                  )}
                </>
              )}
              <button
                type="button"
                className="mt-2 border-0 bg-transparent p-0 font-semibold text-brand"
                onClick={() => setScan(null)}
              >
                Scan another
              </button>
            </div>
          )}
          {links.length > 0 && (
            <section aria-label="Linked codes" className="flex flex-col gap-2">
              <h2 className="t-label m-0 text-ink-muted">Linked codes</h2>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {links.map((l) => (
                  <li
                    key={l.id}
                    className="flex items-center gap-2 rounded-md bg-surface px-3 py-2 shadow-card"
                  >
                    <span className="flex-1 font-mono text-[13px]">{keyLabel(l.code)}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Unlink ${keyLabel(l.code)}`}
                      onClick={() => dispatch('catalog.barcode.unlink', { id: l.id })}
                    >
                      <Trash2 aria-hidden className="h-4 w-4" />
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </SheetContent>
    </Sheet>
  )
}
