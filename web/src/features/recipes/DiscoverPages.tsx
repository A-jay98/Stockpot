import { ArrowLeft, BookmarkPlus, Check, ChevronRight, X } from 'lucide-react'
import { useState } from 'react'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import { useOnline } from '../../pwa/useOnline'
import { Badge, Button, List, ListItem, toast } from '../../ui'
import { Tip } from '../onboarding'
import {
  type DiscoverRecipe,
  type DiscoverSummary,
  saveDiscover,
  sourceName,
  useDiscover,
  useDiscoverRecipe,
  useDismissDiscover,
  useSavedBySource,
} from './discover'
import { RecipeCover } from './look'
import { IngredientsSection } from './parts'
import { ScaleControl, ScaleNotes, useScale, useScaledLines } from './ScaleControl'
import { RecipePreview } from './SharedRecipePage'

export const DISCOVER_PATH = '/cook/discover'
export const ALL_RECIPES_PATH = '/cook/recipes?show=all'

function BackTo({ to, label }: { to: string; label: string }) {
  return (
    <Button asChild variant="secondary" size="icon" aria-label={label}>
      <Link to={to}>
        <ArrowLeft aria-hidden />
      </Link>
    </Button>
  )
}

function Offline() {
  return (
    <p className="t-body-sm m-0 text-ink-muted">You're offline. Discover needs a connection.</p>
  )
}

/** Cook → Discover: new recipes picked for this kitchen every week, until saved or dismissed. */
export function DiscoverPage() {
  const online = useOnline()
  const list = useDiscover()
  const saved = useSavedBySource()
  return (
    <Page title="Discover" actions={<BackTo to="/cook" label="Back to Cook" />}>
      <Tip id="tip.recipes.discover" />
      {!online && !list.data ? (
        <Offline />
      ) : list.isError ? (
        <p className="t-body-sm m-0 text-ink-muted">Couldn't load Discover. Try again.</p>
      ) : !list.data ? (
        <div aria-busy="true" className="min-h-40" />
      ) : list.data.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">Nothing new right now. Check back next week.</p>
      ) : (
        <>
          <List aria-label="Discover">
            {list.data.map((r) => (
              <DiscoverRow key={r.id} r={r} saved={saved.has(r.pageUrl)} />
            ))}
          </List>
          <Credit sources={[...new Set(list.data.map((r) => r.source))]} />
        </>
      )}
      <Button asChild variant="secondary" block>
        <Link to={ALL_RECIPES_PATH}>Browse all recipes</Link>
      </Button>
    </Page>
  )
}

const sourceHome: Record<string, string> = { themealdb: 'https://www.themealdb.com/' }

export function Credit({ sources }: { sources: string[] }) {
  return (
    <p className="t-body-sm m-0 px-1 text-ink-muted">
      Recipes and photos from{' '}
      {sources.map((s, i) => (
        <span key={s}>
          {i > 0 ? ', ' : ''}
          <a href={sourceHome[s]} className="text-brand" target="_blank" rel="noreferrer noopener">
            {sourceName(s)}
          </a>
        </span>
      ))}
    </p>
  )
}

type Row = Omit<DiscoverSummary, 'pickedAt' | 'missing'>

const haveLabel = (r: Row) =>
  r.total > 0 && r.have === r.total ? 'Have it all' : `Have ${r.have} of ${r.total}`

/** `from`: the page to come back to, when it isn't Discover. */
export function DiscoverRow({ r, saved, from }: { r: Row; saved: boolean; from?: string }) {
  return (
    <ListItem
      asChild
      leading={
        <RecipeCover
          recipeId={r.id}
          coverBlob={r.coverBlob ?? null}
          w={256}
          alt=""
          icon={null}
          size={22}
          className="size-full rounded-[10px]"
        />
      }
      title={r.title}
      subtitle={[haveLabel(r), r.area, r.category].filter(Boolean).join(' · ')}
      trailing={
        <span className="flex items-center gap-2">
          {saved ? (
            <Badge tone="fresh">
              <Check aria-hidden />
              Saved
            </Badge>
          ) : null}
          <ChevronRight className="size-4 text-ink-muted" aria-hidden />
        </span>
      }
    >
      <Link to={`${DISCOVER_PATH}/${r.id}`} state={from ? { from } : undefined} />
    </ListItem>
  )
}

/** One recipe from a free source: read it, then save it to the library (or dismiss an offered one). */
export function DiscoverRecipePage() {
  const { id } = useParams()
  const online = useOnline()
  const r = useDiscoverRecipe(id)
  const from: string | undefined = useLocation().state?.from
  const title = from ? 'All recipes' : 'Discover'
  const back = <BackTo to={from ?? DISCOVER_PATH} label={`Back to ${title}`} />
  if (r.data)
    return (
      <Page title={title} actions={back}>
        {r.data.coverBlob ? (
          <RecipeCover
            recipeId={r.data.id}
            coverBlob={r.data.coverBlob}
            w={1024}
            alt={r.data.title}
            icon={null}
            size={64}
            className="h-[200px] w-full rounded-lg"
          />
        ) : null}
        <RecipePreview
          recipe={{ ...r.data, sourceUrl: null }}
          titleAs="h2"
          label={haveLabel(r.data)}
          byline={<Byline recipe={r.data} />}
          action={<SaveBar recipe={r.data} canDismiss={!from && !!r.data.pickedAt} />}
          ingredients={<Ingredients recipe={r.data} />}
        />
      </Page>
    )
  return (
    <Page title={title} actions={back}>
      {r.isError ? (
        <p className="t-body-sm m-0 text-ink-muted">This recipe isn't on Stockpot any more.</p>
      ) : !online ? (
        <Offline />
      ) : (
        <div aria-busy="true" className="min-h-40" />
      )}
    </Page>
  )
}

function Ingredients({ recipe: r }: { recipe: DiscoverRecipe }) {
  const [scale, setScale] = useScale(r.servings)
  const scaled = useScaledLines(r.lines, scale.factor)
  return (
    <IngredientsSection
      lines={r.lines}
      scaled={scale.factor === 1 ? undefined : scaled}
      action={<ScaleControl scale={scale} onChange={setScale} />}
      note={
        <ScaleNotes
          scale={scale}
          steps={r.steps}
          lines={[...scaled.values()]}
          onReset={() => setScale(null)}
        />
      }
    />
  )
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

function Byline({ recipe: r }: { recipe: DiscoverRecipe }) {
  const origin = r.originUrl ? hostOf(r.originUrl) : null
  return (
    <p className="t-body-sm m-0 text-ink-muted">
      From{' '}
      <a href={r.pageUrl} className="text-brand" target="_blank" rel="noreferrer noopener">
        {sourceName(r.source)}
      </a>
      {origin && r.originUrl ? (
        <>
          , originally{' '}
          <a
            href={r.originUrl}
            className="text-brand"
            target="_blank"
            rel="noreferrer noopener nofollow"
          >
            {origin}
          </a>
        </>
      ) : null}
      {r.servings ? '. Portions and time are estimates.' : null}
    </p>
  )
}

function SaveBar({ recipe: r, canDismiss }: { recipe: DiscoverRecipe; canDismiss: boolean }) {
  const navigate = useNavigate()
  const saved = useSavedBySource().get(r.pageUrl)
  const dismiss = useDismissDiscover()
  const [busy, setBusy] = useState(false)
  if (saved)
    return (
      <div className="flex items-center gap-3 rounded-lg bg-brand-soft p-3">
        <p className="t-body-sm m-0 flex-1">This is in your recipes.</p>
        <Button asChild size="sm" variant="secondary">
          <Link to={`/recipes/${saved}`}>Open</Link>
        </Button>
      </div>
    )

  async function save() {
    setBusy(true)
    try {
      const id = await saveDiscover(r)
      toast({ tone: 'success', title: 'Saved to your recipes' })
      navigate(`/recipes/${id}`, { replace: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex gap-2">
      <Button className="flex-1" onClick={save} disabled={busy}>
        <BookmarkPlus aria-hidden />
        Save to my recipes
      </Button>
      {canDismiss ? (
        <Button
          variant="ghost"
          disabled={busy || dismiss.isPending}
          onClick={() =>
            dismiss.mutate(r.id, {
              onSuccess: () => {
                toast({ title: 'Dismissed', description: 'It won’t be suggested again.' })
                navigate(DISCOVER_PATH, { replace: true })
              },
              onError: () => toast({ tone: 'error', title: "Couldn't dismiss it" }),
            })
          }
        >
          <X aria-hidden />
          Dismiss
        </Button>
      ) : null}
    </div>
  )
}
