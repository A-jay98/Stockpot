import { ArrowLeft, ChevronRight } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import { dispatch } from '../../offline/outbox'
import type { Product } from '../../offline/replica'
import { Badge, Button, cn, Switch } from '../../ui'
import { useProducts, useStores } from '../catalog/hooks'
import { Tip } from '../onboarding'
import { StoreBadge } from '../stores/StoreChip'
import { useItemPrices } from './hooks'
import { boughtText, lastBought, money } from './logic'
import { PriceChart } from './PriceChart'
import { PriceSheet } from './PriceSheet'
import { type Price, type PriceUnit, storeKey } from './prices'
import { ReceiptPhotos } from './ReceiptPhotos'

const FEW = 6

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

/** "Dec 12, 2026 · $5.49", or null when it was never bought; undefined while loading. */
export function useLastBoughtText(productId: string | undefined): string | null | undefined {
  const data = useItemPrices(productId)
  if (!data) return undefined
  const last = lastBought(data.history.prices, data.stats)
  return last && [day(last.at), last.cents != null && money(last.cents)].filter(Boolean).join(' · ')
}

const card = 'rounded-lg bg-surface shadow-card'
const rows =
  'm-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border'

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <h2 className="t-label m-0 px-1 text-ink-muted">{title}</h2>
      {children}
    </section>
  )
}

const perText = (cents: number, unit: PriceUnit) => `${money(Math.round(cents))} ${unit.label}`

/** What one purchase was: its printed size, else the size it had before ("about 454 g"). */
const sizeText = (p: Price) =>
  p.guessed && p.size
    ? `about ${boughtText({ ...p.size, count: p.line.count })}`
    : boughtText(p.line)

/** What an item cost over time, from saved receipts: the same food across brands and stores. */
export function PurchasesPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const product = useProducts().find((p) => p.id === id)
  const allStores = useStores()
  const data = useItemPrices(id)
  const [follow, setFollow] = useState<string | null>(null)
  const [picked, setPicked] = useState<string | null>(null)
  const [fixing, setFixing] = useState<string | null>(null)
  const [all, setAll] = useState(false)

  const history = data?.history
  const prices = history?.prices ?? []
  const compared = history?.compared ?? []
  const unit = history?.unit ?? null
  const last = data && lastBought(prices, data.stats)
  const receipt = prices[0]
  const times = (data?.stats ?? [])
    .filter((s) => s.storeId === null)
    .reduce((n, s) => n + s.timesBought, 0)
  const store = (sid: string | null) => allStores.find((s) => s.id === sid)
  const storeName = (p: Price) =>
    store(p.capture.storeId)?.name ?? p.capture.storeText ?? 'Unknown store'
  const lastStore = store(last?.storeId ?? null)
  // The usual price is the last one paid.
  const usual = compared[0]
  const stores = history?.stores ?? []
  const following =
    stores.find((s) => s.key === follow)?.key ?? (usual ? storeKey(usual) : undefined)
  const cheapest = stores[0]?.last
  const dot = compared.find((p) => p.line.id === picked)
  const days = new Set(compared.map((p) => p.at.slice(0, 10))).size
  const brands = (data?.products.length ?? 0) + (data?.apart.length ?? 0) > 1

  return (
    <Page
      title={product?.name ?? 'Prices'}
      actions={
        <Button variant="secondary" size="icon" aria-label="Back" onClick={() => navigate(-1)}>
          <ArrowLeft aria-hidden />
        </Button>
      }
    >
      {data && !last && (
        <p className={cn(card, 't-body-sm m-0 p-4 text-ink-muted')}>
          Not bought yet, as far as Stockpot knows. Prices show up here once you save a receipt with
          it.
        </p>
      )}
      {usual?.per != null && unit && (
        <div className="px-1">
          <div className="t-display">{perText(usual.per, unit)}</div>
          <p className="t-body-sm m-0 text-ink-muted">
            Last price paid, {storeName(usual)}
            {sizeText(usual) && `, ${money(usual.cents ?? 0)} for ${sizeText(usual)}`}
          </p>
        </div>
      )}
      {prices.length > 0 && <Tip id="tip.item.prices" />}
      {unit && following !== undefined && days > 1 && (
        <section aria-label="Price over time" className={cn(card, 'flex flex-col gap-2 p-3.5')}>
          <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-[13px] text-ink-muted">
            <Key dot="bg-brand">
              {storeName(compared.find((p) => storeKey(p) === following) as Price)}
            </Key>
            {stores.length > 1 && <Key dot="bg-ink-muted">Other stores</Key>}
            {compared.some((p) => p.off) && <Key dot="border-2 border-ink-muted">On sale</Key>}
          </div>
          <PriceChart
            prices={compared}
            follow={following}
            picked={picked}
            onPick={(p) => {
              setPicked(p.line.id)
              setFollow(storeKey(p))
            }}
            storeName={storeName}
            perLabel={unit.label}
          />
          {dot?.per != null ? (
            <button
              type="button"
              onClick={() => setFixing(dot.line.id)}
              className="flex min-h-11 items-center gap-2 rounded-md border-0 bg-surface-2 px-3 py-2 text-left text-[14px] text-ink"
            >
              <span className="min-w-0 flex-1">
                <b>{perText(dot.per, unit)}</b>
                {`, ${money(dot.cents ?? 0)}${sizeText(dot) && ` for ${sizeText(dot)}`}`}
              </span>
              <span className="shrink-0 text-[13px] text-ink-muted">{day(dot.at)}</span>
              <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
            </button>
          ) : (
            <p className="m-0 text-[13px] text-ink-muted">
              Tap a dot for what you paid
              {stores.length > 1 && ', or a store below to follow it'}.
            </p>
          )}
        </section>
      )}
      {unit && cheapest?.per != null && stores.length > 1 && (
        <Section title="Last price by store">
          <ul className={cn(rows, 'overflow-hidden py-0')}>
            {stores.map(({ key, last: p }) => {
              const s = store(p.capture.storeId)
              const more = Math.round(((p.per ?? 0) / (cheapest.per ?? 1) - 1) * 100)
              return (
                <li key={key}>
                  <button
                    type="button"
                    aria-pressed={key === following}
                    onClick={() => {
                      setFollow(key)
                      setPicked(null)
                    }}
                    className={cn(
                      'flex w-full items-center gap-3 border-0 px-4 py-[11px] text-left text-ink',
                      key === following ? 'bg-brand-soft' : 'bg-transparent hover:bg-surface-2',
                    )}
                  >
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-center gap-1.5 font-semibold">
                        {s && <StoreBadge store={s} size={18} />}
                        <span className="truncate">{storeName(p)}</span>
                      </span>
                      <span className="text-[13px] text-ink-muted">
                        {[
                          `${money(p.cents ?? 0)}${sizeText(p) && ` for ${sizeText(p)}`}`,
                          day(p.at),
                        ].join(' · ')}
                      </span>
                    </span>
                    <span className="flex shrink-0 flex-col items-end gap-0.5">
                      <span className="tabular font-semibold">{perText(p.per ?? 0, unit)}</span>
                      {p === cheapest ? (
                        <Badge tone="fresh">Cheapest</Badge>
                      ) : (
                        more > 0 && <span className="text-[13px] text-ink-muted">{more}% more</span>
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        </Section>
      )}
      {last && (
        <Section title="Prices paid">
          {receipt ? (
            <ul className={rows}>
              {prices.slice(0, all ? undefined : FEW).map((p) => (
                <li key={p.line.id}>
                  <PaidRow
                    price={p}
                    unit={unit}
                    storeName={storeName(p)}
                    badge={store(p.capture.storeId)}
                    named={(data?.products.length ?? 0) > 1}
                    onOpen={() => setFixing(p.line.id)}
                  />
                </li>
              ))}
              {!all && prices.length > FEW && (
                <li>
                  <button
                    type="button"
                    onClick={() => setAll(true)}
                    className="min-h-12 w-full border-0 bg-transparent font-semibold text-brand"
                  >
                    Show all {prices.length}
                  </button>
                </li>
              )}
            </ul>
          ) : (
            <p className="t-body-sm m-0 px-1 text-ink-muted">
              No receipt with it yet, so no prices.
            </p>
          )}
        </Section>
      )}
      {last && (
        <section aria-label="Last bought" className={cn(card, 'flex items-start gap-3 p-4')}>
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
      {brands && data && product && (
        <Compared product={product} products={data.products} apart={data.apart} />
      )}
      <PriceSheet
        price={prices.find((p) => p.line.id === fixing) ?? null}
        storeName={storeName}
        onClose={() => setFixing(null)}
      />
    </Page>
  )
}

function Key({ dot, children }: { dot: string; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden className={cn('size-2.5 rounded-full', dot)} />
      {children}
    </span>
  )
}

function PaidRow({
  price: p,
  unit,
  storeName,
  badge,
  named,
  onOpen,
}: {
  price: Price
  unit: PriceUnit | null
  storeName: string
  badge: Parameters<typeof StoreBadge>[0]['store'] | undefined
  /** Several products share the history: say which one it was. */
  named: boolean
  onOpen: () => void
}) {
  const what = [p.product?.brand, p.product?.name].filter(Boolean).join(' ')
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 border-0 bg-transparent px-4 py-[11px] text-left text-ink hover:bg-surface-2"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-1.5 font-semibold">
          {badge && <StoreBadge store={badge} size={18} />}
          <span className="truncate">{storeName}</span>
        </span>
        <span className="text-[13px] text-ink-muted">
          {[day(p.at), sizeText(p)].filter(Boolean).join(' · ')}
        </span>
        {named && what && <span className="truncate text-[13px] text-ink-muted">{what}</span>}
      </span>
      <span className="flex shrink-0 flex-col items-end gap-0.5">
        <span className={cn('tabular font-semibold', p.status !== 'ok' && 'text-ink-muted')}>
          {p.cents != null ? money(p.cents) : 'No price'}
        </span>
        {p.status === 'check' ? (
          <Badge tone="soon">Is this right?</Badge>
        ) : p.status === 'out' ? (
          <Badge>Left out</Badge>
        ) : (
          <>
            {p.per != null && unit && (p.line.count > 1 || !!p.size) && (
              <span className="tabular text-[13px] text-ink-muted">{perText(p.per, unit)}</span>
            )}
            {p.off > 0 && <Badge tone="fresh">{money(p.off)} off</Badge>}
          </>
        )}
      </span>
      <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
    </button>
  )
}

/** The products that share this history; switching one off gives it a history of its own. */
function Compared({
  product,
  products,
  apart,
}: {
  product: Product
  products: Product[]
  apart: Product[]
}) {
  // An item kept apart only decides about itself.
  const shown = product.priceApart
    ? [product]
    : [...products, ...apart].sort((a, b) => a.name.localeCompare(b.name))
  return (
    <Section title={product.priceApart ? 'Kept apart' : 'Compared as the same food'}>
      <ul className={rows}>
        {shown.map((p) => (
          <li key={p.id} className="flex min-h-12 items-center gap-3 px-4 py-2">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-semibold">
                {product.priceApart ? 'Compare with the same food' : p.name}
              </span>
              {!product.priceApart && p.brand && (
                <span className="text-[13px] text-ink-muted">{p.brand}</span>
              )}
            </span>
            <Switch
              aria-label={`Compare ${[p.brand, p.name].filter(Boolean).join(' ')}`}
              checked={!p.priceApart}
              onCheckedChange={(on) =>
                void dispatch('catalog.product.update', { id: p.id, priceApart: !on })
              }
            />
          </li>
        ))}
      </ul>
    </Section>
  )
}
