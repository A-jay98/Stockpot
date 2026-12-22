import { useDeferredValue, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { useOnline } from '../../../pwa/useOnline'
import { Button, cn, List, Segmented } from '../../../ui'
import {
  type CatalogueSort,
  categoriesOf,
  filterCatalogue,
  indexCatalogue,
  useCatalogue,
} from '../catalogue'
import { Credit, DiscoverRow } from '../DiscoverPages'
import { useSavedBySource } from '../discover'
import { SearchField } from '../SearchField'

const PAGE = 40

const sortOptions: { value: CatalogueSort; label: string }[] = [
  { value: 'kitchen', label: 'Best for my kitchen' },
  { value: 'az', label: 'A–Z' },
]

type Filters = { q: string; category: string; sort: CatalogueSort; shown: number }

const note = (text: string) => <p className="t-body-sm m-0 px-1 text-ink-muted">{text}</p>

/** Every recipe from the free sources: search, filter by category, open one and save it. */
export function AllTab() {
  const online = useOnline()
  const { data, isError } = useCatalogue()
  const saved = useSavedBySource()
  const [params, setParams] = useSearchParams()
  const [f, setF] = useState<Filters>(() => ({
    q: params.get('q') ?? '',
    category: params.get('category') ?? '',
    sort: params.get('sort') === 'az' ? 'az' : 'kitchen',
    shown: Math.max(PAGE, Number(params.get('shown')) || 0),
  }))
  // The address keeps the filters, so coming back from a recipe finds the same list.
  const update = (change: Partial<Filters>) => {
    const next = { ...f, shown: PAGE, ...change }
    setF(next)
    const p = new URLSearchParams({ show: 'all' })
    if (next.q) p.set('q', next.q)
    if (next.category) p.set('category', next.category)
    if (next.sort !== 'kitchen') p.set('sort', next.sort)
    if (next.shown > PAGE) p.set('shown', String(next.shown))
    setParams(p, { replace: true })
  }

  const index = useMemo(() => indexCatalogue(data ?? []), [data])
  const categories = useMemo(() => categoriesOf(data ?? []), [data])
  const q = useDeferredValue(f.q)
  const found = useMemo(
    () => filterCatalogue(index, { q, category: f.category, sort: f.sort }),
    [index, q, f.category, f.sort],
  )

  if (!data) {
    if (isError) return note("Couldn't load the recipes. Try again.")
    if (!online) return note("You're offline. All recipes needs a connection.")
    return <div aria-busy="true" className="min-h-40" />
  }
  if (data.length === 0)
    return note('No recipes to browse yet. An admin can turn on a recipe source.')

  const from = `/cook/recipes?${params}`
  return (
    <div className="flex flex-col gap-3">
      <SearchField
        value={f.q}
        onChange={(e) => update({ q: e.target.value })}
        placeholder="Name, cuisine or ingredient"
        aria-label="Search all recipes"
      />
      <fieldset
        aria-label="Category"
        className="-mx-4 my-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 px-4 py-0 md:mx-0 md:flex-wrap md:px-0"
      >
        {['', ...categories].map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={f.category === c}
            onClick={() => update({ category: c })}
            className={cn(
              'flex h-8 shrink-0 items-center rounded-full border border-border bg-surface px-3 text-[13px] leading-none font-semibold whitespace-nowrap text-ink-muted',
              f.category === c && 'border-brand bg-brand-soft text-brand',
            )}
          >
            {c || 'Everything'}
          </button>
        ))}
      </fieldset>
      <Segmented
        value={f.sort}
        onValueChange={(sort) => update({ sort })}
        options={sortOptions}
        aria-label="Sort"
      />
      <p role="status" className="t-body-sm m-0 px-1 text-ink-muted">
        {found.length === 0
          ? `No recipe matches${q ? ` “${q}”` : ' that'}${f.category ? ` in ${f.category}` : ''}.`
          : `${found.length} ${found.length === 1 ? 'recipe' : 'recipes'}`}
      </p>
      {found.length > 0 ? (
        <List aria-label="All recipes">
          {found.slice(0, f.shown).map((r) => (
            <DiscoverRow key={r.id} r={r} saved={saved.has(r.pageUrl)} from={from} />
          ))}
        </List>
      ) : null}
      {found.length > f.shown ? (
        <Button variant="secondary" block onClick={() => update({ shown: f.shown + PAGE })}>
          Show more
        </Button>
      ) : null}
      <Credit sources={[...new Set(data.map((r) => r.source))]} />
    </div>
  )
}
