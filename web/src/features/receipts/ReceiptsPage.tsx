import { Camera, ChevronRight, Receipt } from 'lucide-react'
import { Link } from 'react-router'
import { Page } from '../../app/Page'
import type { Capture, CaptureStatus } from '../../offline/replica'
import { Badge, type BadgeProps, Button } from '../../ui'
import { useStores } from '../catalog/hooks'
import { Tip } from '../onboarding'
import { BlobImage } from '../photos/BlobImage'
import { StoreBadge } from '../stores/StoreChip'
import { useReceipts } from './hooks'
import { boughtAt, money, receiptTotal } from './logic'
import { UndoReceipt } from './UndoReceipt'

const status: Partial<Record<CaptureStatus, [string, BadgeProps['tone']]>> = {
  queued: ['Waiting', 'neutral'],
  reading: ['Reading…', 'brand'],
  matching: ['Matching…', 'brand'],
  waiting_quota: ['Waiting for AI quota', 'neutral'],
  review: ['Check it', 'soon'],
  needs_input: ['Couldn’t read', 'soon'],
  failed: ['Couldn’t read', 'soon'],
}

/** Saved in the last day: undo is offered in the list too. Older ones have it when opened. */
const justSaved = (c: Capture) =>
  c.status === 'committed' &&
  !c.undoneAt &&
  !!c.committedAt &&
  Date.now() - Date.parse(c.committedAt) < 24 * 60 * 60 * 1000

/** Receipts grouped by the month they were bought in, newest first. */
export function byMonth(receipts: Capture[]): [string, Capture[]][] {
  const out = new Map<string, Capture[]>()
  for (const c of receipts) {
    const m = new Date(boughtAt(c)).toLocaleDateString(undefined, {
      month: 'long',
      year: 'numeric',
    })
    out.set(m, [...(out.get(m) ?? []), c])
  }
  return [...out]
}

/** More → Receipts: every receipt photographed, with its photo. */
export function ReceiptsPage() {
  const receipts = useReceipts()
  const stores = useStores()
  return (
    <Page
      title="Receipts"
      actions={
        <Button asChild size="sm">
          <Link to="/capture?tab=receipt">
            <Camera aria-hidden />
            Add
          </Link>
        </Button>
      }
    >
      <Tip id="tip.receipts.review" />
      {receipts?.length === 0 && (
        <p className="t-body-sm m-0 text-ink-muted">
          No receipts yet. Photograph one and Stockpot keeps its prices and the photo.
        </p>
      )}
      {byMonth(receipts ?? []).map(([month, list]) => (
        <section key={month} aria-label={month} className="flex flex-col gap-2">
          <h2 className="t-label m-0 px-1 text-ink-muted">{month}</h2>
          <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
            {list.map((c) => {
              const store = stores.find((s) => s.id === c.storeId)
              const total = receiptTotal(c)
              const badge = status[c.status]
              const n = c.summary.lines
              return (
                <li key={c.id} className="flex items-center">
                  <Link
                    to={`/captures/${c.id}`}
                    className="flex min-w-0 flex-1 items-center gap-3 px-4 py-[11px] text-ink no-underline hover:bg-surface-2"
                  >
                    <span className="flex h-16 w-12 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border bg-surface-2 text-ink-muted">
                      {c.blobRefs[0] ? (
                        <BlobImage
                          blobRef={c.blobRefs[0]}
                          w={256}
                          alt=""
                          className="size-full object-cover"
                        />
                      ) : (
                        <Receipt aria-hidden className="size-5" />
                      )}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex min-w-0 items-center gap-1.5 font-semibold">
                        {store && <StoreBadge store={store} size={18} />}
                        <span className="truncate">{store?.name ?? c.storeText ?? 'Receipt'}</span>
                      </span>
                      <span className="text-[13px] text-ink-muted">
                        {new Date(boughtAt(c)).toLocaleDateString(undefined, {
                          weekday: 'short',
                          month: 'short',
                          day: 'numeric',
                        })}
                        {!!n && ` · ${n} ${n === 1 ? 'line' : 'lines'}`}
                      </span>
                    </span>
                    {total != null && (
                      <span className="tabular shrink-0 font-semibold">{money(total)}</span>
                    )}
                    {badge && <Badge tone={badge[1]}>{badge[0]}</Badge>}
                    {!justSaved(c) && (
                      <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
                    )}
                  </Link>
                  {justSaved(c) && (
                    <UndoReceipt
                      id={c.id}
                      className="mr-3 shrink-0"
                      aria-label={`Undo ${store?.name ?? c.storeText ?? 'receipt'}`}
                    />
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      ))}
    </Page>
  )
}
