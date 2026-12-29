import { ArrowDown, Refrigerator, Search, UserRound, X } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { AccountSheet } from '../../app/AccountSheet'
import { Page } from '../../app/Page'
import { Button, List, Segmented, StateBadge } from '../../ui'
import { FoodIcon } from '../../ui/food-icons'
import { SwipeRow } from '../../ui/swipe-row'
import { useCategories } from '../catalog/hooks'
import { Tip } from '../onboarding'
import { useMealPlanning } from '../plan/flag'
import { usePlan } from '../plan/usePlan'
import { whenLabel } from '../plan/when'
import { today as todayOf } from './dates'
import { type StockRow, useStock } from './hooks'
import { useLowOut } from './lowOut'
import { StockListItem } from './StockListItem'
import { expiryChip, freshness, isLow } from './status'

type Group = 'location' | 'category'
type Show = 'all' | 'soon' | 'expired' | 'low'

const norm = (s: string) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** Soonest first; undated items last. */
const byExpiry = (a: StockRow, b: StockRow) =>
  (a.item.expiresOn ?? '9999').localeCompare(b.item.expiresOn ?? '9999') ||
  a.name.localeCompare(b.name)

const plural = (n: number) => `${n} ${n === 1 ? 'item' : 'items'}`

/** Expired and soon items, what to eat first: the Use soon strip. */
export function useSoonRows(stock: StockRow[], now: string): StockRow[] {
  return stock
    .filter((r) => {
      const f = freshness(r.item, now)
      return f === 'expired' || f === 'soon'
    })
    .sort(byExpiry)
}

export function InventoryPage() {
  const stock = useStock()
  const categories = useCategories()
  const lowOut = useLowOut()
  const [params, setParams] = useSearchParams()
  const plan = usePlan(useMealPlanning())
  /** The day the meal plan first counts on this item. */
  const plannedFor = (itemId: string) => {
    const id = plan?.demand.stockFor.get(itemId)
    const entry = id ? plan?.entries.find((e) => e.id === id) : undefined
    return plan && entry ? whenLabel(entry, plan.today) : undefined
  }
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [group, setGroup] = useState<Group>('location')
  const [swiped, setSwiped] = useState<string | null>(null)
  const show = (params.get('show') as Show | null) ?? 'all'
  const now = todayOf()
  const useSoon = useSoonRows(stock, now)

  const groups = useMemo(() => {
    const q = norm(query.trim())
    const rows = stock
      .filter((r) => !q || norm(`${r.name} ${r.ingredient?.name ?? ''}`).includes(q))
      .filter((r) => {
        const f = freshness(r.item, now)
        return show === 'all' || (show === 'low' ? isLow(r.item) : f === show)
      })
      .sort(byExpiry)
    const by = new Map<string, { title: string; order: number; rows: StockRow[] }>()
    for (const r of rows) {
      const cat = categories.find((c) => c.id === r.categoryId)
      const [key, title, order] =
        group === 'location'
          ? [r.location?.id ?? '-', r.location?.name ?? 'No place', r.location?.sort ?? 9999]
          : [cat?.id ?? '-', cat?.name ?? 'Other', cat?.sort ?? 9999]
      const g = by.get(key) ?? { title, order, rows: [] }
      g.rows.push(r)
      by.set(key, g)
    }
    return [...by.values()].sort((a, b) => a.order - b.order)
  }, [stock, categories, query, group, show, now])

  const closeSearch = () => {
    setSearching(false)
    setQuery('')
  }

  return (
    <Page
      title="Kitchen"
      actions={
        <>
          <Button
            variant="ghost"
            size="icon"
            aria-label={searching ? 'Close search' : 'Search kitchen'}
            aria-pressed={searching}
            onClick={() => (searching ? closeSearch() : setSearching(true))}
          >
            {searching ? <X aria-hidden /> : <Search aria-hidden />}
          </Button>
          <AccountSheet
            trigger={
              <button
                type="button"
                aria-label="Account"
                className="grid size-9 place-items-center rounded-full border-0 bg-brand-soft text-brand md:hidden"
              >
                <UserRound className="size-5" aria-hidden />
              </button>
            }
          />
        </>
      }
    >
      {searching && (
        <label className="flex items-center gap-2 rounded-md border border-border bg-surface px-3 py-[9px] text-ink-muted [&_svg]:size-5">
          <Search aria-hidden />
          <input
            // biome-ignore lint/a11y/noAutofocus: opened on purpose by the search button
            autoFocus
            placeholder="Search your kitchen"
            aria-label="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && closeSearch()}
            className="min-w-0 flex-1 border-0 bg-transparent text-base text-ink outline-none"
          />
        </label>
      )}
      {stock.length === 0 ? (
        <FillKitchenCard />
      ) : (
        <>
          <Segmented<Group>
            aria-label="Group by"
            className="self-start"
            value={group}
            onValueChange={setGroup}
            options={[
              { value: 'location', label: 'By place' },
              { value: 'category', label: 'By category' },
            ]}
          />
          {useSoon.length > 0 && show === 'all' && !query && (
            <UseSoonStrip rows={useSoon} now={now} />
          )}
          {show !== 'all' && (
            <button
              type="button"
              className="self-start rounded-full border-0 bg-brand-soft px-3 py-1 text-sm font-semibold text-brand"
              onClick={() => setParams({})}
            >
              Showing {show === 'soon' ? 'expiring soon' : show} · clear
            </button>
          )}
          <Tip id="tip.kitchen.swipe" />
          <Tip id="tip.inventory.item" />
          {groups.length === 0 ? (
            <p className="t-body-sm m-0 rounded-lg bg-surface p-4 text-ink-muted shadow-card">
              No items match.
            </p>
          ) : (
            <div className="flex flex-col gap-4 md:grid md:grid-cols-[repeat(auto-fit,minmax(320px,1fr))] md:items-start">
              {groups.map((g) => (
                <section key={g.title} aria-label={g.title} className="flex flex-col gap-2">
                  <h2 className="m-0 flex items-baseline justify-between gap-2 text-[17px] font-semibold">
                    {g.title}
                    <span className="tabular text-[13px] font-semibold text-ink-muted">
                      {plural(g.rows.length)}
                    </span>
                  </h2>
                  <List className="overflow-hidden">
                    {g.rows.map((r) => (
                      <StockListItem
                        key={r.item.id}
                        row={r}
                        now={now}
                        showPlace={group !== 'location'}
                        plannedFor={plannedFor(r.item.id)}
                        wrap={(content) => (
                          <SwipeRow
                            open={swiped === r.item.id}
                            onOpenChange={(o) => setSwiped(o ? r.item.id : null)}
                            end={[
                              {
                                label: 'Low',
                                icon: <ArrowDown aria-hidden />,
                                tone: 'bg-low text-on-brand',
                                onAction: () => lowOut(r, 'low'),
                              },
                              {
                                label: 'Out',
                                icon: <X aria-hidden />,
                                tone: 'bg-expired text-on-brand',
                                onAction: () => lowOut(r, 'out'),
                              },
                            ]}
                          >
                            {content}
                          </SwipeRow>
                        )}
                      />
                    ))}
                  </List>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </Page>
  )
}

/** What to eat first, as a row of cards, with the way to recipes that use them. */
function UseSoonStrip({ rows, now }: { rows: StockRow[]; now: string }) {
  return (
    <section aria-label="Use soon" className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <h2 className="t-label m-0 text-ink-muted">Use soon</h2>
        <Link to="/cook" className="text-sm font-bold text-brand no-underline">
          Recipes for these
        </Link>
      </div>
      <ul className="-mx-4 m-0 flex list-none snap-x scroll-px-4 gap-2.5 overflow-x-auto px-4 pb-1 md:mx-0 md:px-0 [scrollbar-width:none]">
        {rows.map((r) => {
          const f = freshness(r.item, now)
          const state = f === 'expired' ? 'expired' : 'soon'
          return (
            <li key={r.item.id} className="shrink-0 snap-start">
              <Link
                to={`/kitchen/${r.item.id}`}
                className="flex w-[124px] flex-col gap-2 rounded-lg bg-surface p-3 text-ink no-underline shadow-card hover:bg-surface-2"
              >
                <span className="grid size-[38px] place-items-center rounded-[10px] bg-surface-2">
                  <FoodIcon k={r.icon} size={22} />
                </span>
                <span className="line-clamp-2 min-h-10 text-[15px] leading-5 font-semibold">
                  {r.product.name}
                </span>
                <StateBadge state={state} className="self-start">
                  {state === 'expired' ? 'Expired' : expiryChip(r.item, now)}
                </StateBadge>
              </Link>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** Empty Kitchen: the way into the shelf-by-shelf stock-up. */
function FillKitchenCard() {
  return (
    <section
      aria-label="Your kitchen is empty"
      className="flex flex-col items-start gap-2 rounded-lg bg-brand-soft p-5"
    >
      <h2 className="t-title m-0 font-display text-[22px] leading-7">Your kitchen is empty</h2>
      <p className="t-body-sm m-0 text-ink-muted">
        Go shelf by shelf: scan barcodes, search, or tap suggestions.
      </p>
      <Button asChild className="mt-1">
        <Link to="/kitchen/fill">
          <Refrigerator aria-hidden />
          Fill your kitchen
        </Link>
      </Button>
    </section>
  )
}
