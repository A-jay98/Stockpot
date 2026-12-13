import { ArrowLeft, BookmarkPlus, Check, ChevronRight, Globe, Users } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import type { Recipe } from '../../offline/replica'
import { useOnline } from '../../pwa/useOnline'
import { Badge, Button, List, ListItem, Switch, toast } from '../../ui'
import { Tip } from '../onboarding'
import {
  addPublicCopy,
  type PublicRecipe,
  type PublicRecipeSummary,
  usePublicRecipe,
  usePublicRecipes,
  useRecipePublic,
  useSetRecipePublic,
} from './community'
import { RecipeTile } from './look'
import { SearchField } from './SearchField'
import { RecipePreview } from './SharedRecipePage'
import { formatMinutes } from './slots/SavedTab'

export const COMMUNITY_PATH = '/cook/community'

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
    <p className="t-body-sm m-0 text-ink-muted">
      You're offline. Community recipes need a connection.
    </p>
  )
}

/** Cook → Community: recipes anyone on Stockpot made public, newest first, with search. */
export function CommunityPage() {
  const online = useOnline()
  const [q, setQ] = useState('')
  const [debounced, setDebounced] = useState('')
  useEffect(() => {
    const t = setTimeout(() => setDebounced(q.trim()), 250)
    return () => clearTimeout(t)
  }, [q])
  const list = usePublicRecipes(debounced)

  return (
    <Page title="Community recipes" actions={<BackTo to="/cook" label="Back to Cook" />}>
      <Tip id="tip.recipes.community" />
      <SearchField
        aria-label="Search community recipes"
        placeholder="Search by name or tag"
        value={q}
        onChange={(e) => setQ(e.target.value)}
      />
      {!online && !list.data ? (
        <Offline />
      ) : list.isError ? (
        <p className="t-body-sm m-0 text-ink-muted">Couldn't load community recipes. Try again.</p>
      ) : !list.data ? (
        <div aria-busy="true" className="min-h-40" />
      ) : list.data.length === 0 ? (
        <p className="t-body-sm m-0 text-ink-muted">
          {debounced
            ? `No public recipes match “${debounced}”.`
            : 'No public recipes yet. Open one of yours and turn on Share with everyone.'}
        </p>
      ) : (
        <List aria-label="Community recipes">
          {list.data.map((r) => (
            <CommunityRow key={r.id} r={r} />
          ))}
        </List>
      )}
    </Page>
  )
}

function summaryMeta(r: PublicRecipeSummary) {
  return [
    r.author ? `by ${r.author}` : null,
    r.totalMinutes ? formatMinutes(r.totalMinutes) : null,
    `${r.lineCount} ${r.lineCount === 1 ? 'ingredient' : 'ingredients'}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

function CommunityRow({ r }: { r: PublicRecipeSummary }) {
  return (
    <ListItem
      asChild
      leading={<RecipeTile recipeId={r.id} icon={null} size={20} className="size-full" />}
      title={r.title}
      subtitle={summaryMeta(r)}
      trailing={
        <span className="flex items-center gap-2">
          {r.mine ? (
            <Badge tone="brand">Yours</Badge>
          ) : r.myCopyId ? (
            <Badge tone="fresh">
              <Check aria-hidden />
              Added
            </Badge>
          ) : null}
          <ChevronRight className="size-4 text-ink-muted" aria-hidden />
        </span>
      }
    >
      <Link to={`${COMMUNITY_PATH}/${r.id}`} />
    </ListItem>
  )
}

/** One public recipe: read it, then add an independent copy to the library. */
export function PublicRecipePage() {
  const { id } = useParams()
  const online = useOnline()
  const r = usePublicRecipe(id)
  const back = <BackTo to={COMMUNITY_PATH} label="Back to community recipes" />
  if (r.data)
    return (
      <Page title="Community" actions={back}>
        <RecipePreview
          recipe={r.data}
          titleAs="h2"
          label="Community recipe"
          byline={
            <p className="t-body-sm m-0 flex items-center gap-1.5 text-ink-muted">
              <Users aria-hidden className="size-4" />
              {r.data.author ? `Shared by ${r.data.author}` : 'Shared on Stockpot'}
            </p>
          }
          action={<AddBar recipe={r.data} />}
        />
      </Page>
    )
  return (
    <Page title="Community" actions={back}>
      {r.isError ? (
        <p className="t-body-sm m-0 text-ink-muted">This recipe isn't public any more.</p>
      ) : !online ? (
        <Offline />
      ) : (
        <div aria-busy="true" className="min-h-40" />
      )}
    </Page>
  )
}

function AddBar({ recipe: r }: { recipe: PublicRecipe }) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  if (r.mine)
    return (
      <div className="flex items-center gap-3 rounded-lg bg-brand-soft p-3">
        <p className="t-body-sm m-0 flex-1">
          This is your recipe. Everyone on Stockpot can see it.
        </p>
        <Button asChild size="sm" variant="secondary">
          <Link to={`/recipes/${r.id}`}>Open</Link>
        </Button>
      </div>
    )

  async function add() {
    setBusy(true)
    try {
      const id = await addPublicCopy(r)
      toast({
        tone: 'success',
        title: 'Added to your recipes',
        description: 'It’s your copy now: edit it as you like.',
      })
      navigate(`/recipes/${id}`, { replace: true })
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      {r.myCopyId ? (
        <p className="t-body-sm m-0 text-ink-muted">
          You already added this. <Link to={`/recipes/${r.myCopyId}`}>Open your copy</Link>, or add
          it again for a fresh one.
        </p>
      ) : null}
      <Button block onClick={add} disabled={busy}>
        <BookmarkPlus aria-hidden />
        Add to my recipes
      </Button>
    </div>
  )
}

/** On a recipe page: the "Share with everyone on Stockpot" switch. Online only; ideas can't be shared. */
export function PublicSection({ recipe }: { recipe: Recipe }) {
  const online = useOnline()
  const status = useRecipePublic(recipe.id, recipe.saved && online)
  const set = useSetRecipePublic(recipe.id)
  if (!recipe.saved) return null
  const published = status.data?.published ?? false
  const copies = status.data?.copies ?? 0

  async function toggle(on: boolean) {
    try {
      await set.mutateAsync(on)
      toast(
        on
          ? {
              tone: 'success',
              title: 'Shared with everyone',
              description: 'Anyone on Stockpot can find it in Community recipes and add a copy.',
            }
          : { title: 'Not public any more', description: 'Copies people already added stay.' },
      )
    } catch (err) {
      toast({
        tone: 'error',
        title: on ? "Couldn't share it" : "Couldn't stop sharing it",
        description: err instanceof Error ? err.message : undefined,
      })
    }
  }

  const hint = !online
    ? 'Connect to change this.'
    : published
      ? copies
        ? `Public · ${copies} ${copies === 1 ? 'person has' : 'people have'} added it`
        : 'Public · your edits show up for everyone'
      : 'Others can find it in Community recipes and add their own copy.'

  return (
    <section
      aria-label="Share with everyone"
      className="flex items-center gap-3 rounded-lg bg-surface p-4 shadow-card"
    >
      <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand [&_svg]:size-[19px]">
        <Globe aria-hidden />
      </span>
      <label htmlFor="recipe-public" className="flex min-w-0 flex-1 flex-col">
        <span className="font-semibold">Share with everyone on Stockpot</span>
        <span className="text-[13px] leading-5 text-ink-muted">{hint}</span>
      </label>
      <Switch
        id="recipe-public"
        checked={published}
        disabled={!online || !status.data || set.isPending}
        onCheckedChange={(on) => void toggle(on)}
      />
    </section>
  )
}

/** Chip on a copy: where it came from. */
export function CopiedChip({ recipe }: { recipe: Recipe }) {
  if (!recipe.copiedFrom) return null
  return (
    <Link to={`${COMMUNITY_PATH}/${recipe.copiedFrom}`} className="no-underline">
      <Badge tone="neutral">
        <Users aria-hidden />
        From Community
      </Badge>
    </Link>
  )
}
