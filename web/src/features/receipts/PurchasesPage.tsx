import { ArrowLeft, ChevronRight } from 'lucide-react'
import { Link, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import { Button } from '../../ui'
import { useProducts, useStores } from '../catalog/hooks'
import { StoreBadge } from '../stores/StoreChip'
import { usePurchases } from './hooks'
import { boughtText, lastBought, money } from './logic'
import { ReceiptPhotos } from './ReceiptPhotos'

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** "Dec 12, 2026 · $5.49", or null when it was never bought; undefined while loading. */
export function useLastBoughtText(productId: string | undefined): string | null | undefined {
  const data = usePurchases(productId)
  if (!data) return undefined
  const last = lastBought(data.list, data.stats)
  return last && [day(last.at), last.cents != null && money(last.cents)].filter(Boolean).join(' · ')
}

/** One product's past purchases: when it was last bought, the last receipt and each price paid. */
export function PurchasesPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const product = useProducts().find((p) => p.id === id)
  const stores = useStores()
  const data = usePurchases(id)
  const store = (sid: string | null) => stores.find((s) => s.id === sid)
  const last = data && lastBought(data.list, data.stats)
  const receipt = data?.list[0]
  const times = data?.stats.find((s) => s.storeId === null)?.timesBought ?? 0
  const lastStore = store(last?.storeId ?? null)
  return (
    <Page
      title={product?.name ?? 'Purchases'}
      actions={
        <Button variant="secondary" size="icon" aria-label="Back" onClick={() => navigate(-1)}>
          <ArrowLeft aria-hidden />
        </Button>
      }
    >
      {data && !last && (
        <p className="t-body-sm m-0 rounded-lg bg-surface p-4 text-ink-muted shadow-card">
          Not bought yet, as far as Stockpot knows. Prices show up here once you save a receipt with
          it.
        </p>
      )}
      {last && (
        <section
          aria-label="Last bought"
          className="flex items-start gap-3 rounded-lg bg-surface p-4 shadow-card"
        >
          {receipt && <ReceiptPhotos refs={receipt.capture.blobRefs.slice(0, 1)} />}
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
            <span className="t-label text-ink-muted">Last bought</span>
            <b className="text-[17px]">
              {day(last.at)}
              {last.cents != null && ` · ${money(last.cents)}`}
            </b>
            {lastStore && (
              <span className="flex items-center gap-1.5 text-[14px]">
                <StoreBadge store={lastStore} size={18} />
                {lastStore.name}
              </span>
            )}
            {times > 0 && (
              <span className="text-[13px] text-ink-muted">
                Ticked or added {times} {times === 1 ? 'time' : 'times'}
              </span>
            )}
            {receipt && (
              <Link
                to={`/captures/${receipt.capture.id}`}
                className="text-[14px] font-semibold text-brand"
              >
                Open the last receipt
              </Link>
            )}
          </div>
        </section>
      )}
      {last && (
        <section aria-label="Prices paid" className="flex flex-col gap-2">
          <h2 className="t-label m-0 px-1 text-ink-muted">Prices paid</h2>
          {receipt ? (
            <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
              {data.list.map((p) => {
                const s = store(p.capture.storeId)
                return (
                  <li key={p.line.id}>
                    <Link
                      to={`/captures/${p.capture.id}`}
                      className="flex items-center gap-3 px-4 py-[11px] text-ink no-underline hover:bg-surface-2"
                    >
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex items-center gap-1.5 font-semibold">
                          {s && <StoreBadge store={s} size={18} />}
                          <span className="truncate">
                            {s?.name ?? p.capture.storeText ?? 'Receipt'}
                          </span>
                        </span>
                        <span className="text-[13px] text-ink-muted">
                          {[day(p.at), boughtText(p.line)].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                      <span className="flex shrink-0 flex-col items-end">
                        <span className="tabular font-semibold">
                          {p.cents != null ? money(p.cents) : 'No price'}
                        </span>
                        {p.cents != null && p.line.count > 1 && (
                          <span className="tabular text-[13px] text-ink-muted">
                            {money(Math.round(p.cents / p.line.count))} each
                          </span>
                        )}
                      </span>
                      <ChevronRight aria-hidden className="size-4 text-ink-muted" />
                    </Link>
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="t-body-sm m-0 px-1 text-ink-muted">
              No receipt with it yet, so no prices.
            </p>
          )}
        </section>
      )}
    </Page>
  )
}
