import {
  BookOpen,
  Check,
  ChefHat,
  ChevronRight,
  Clock,
  History,
  LibraryBig,
  Link2,
  List as ListIcon,
  Plus,
  Search,
  Sparkles,
  Users,
  X,
} from 'lucide-react'
import { type ReactNode, useState } from 'react'
import { Link, Navigate, useLocation, useNavigate } from 'react-router'
import { Page } from '../../app/Page'
import { dispatch } from '../../offline/outbox'
import { Badge, Button, List, ListItem, toast } from '../../ui'
import { Tip } from '../onboarding'
import { CookPlan } from '../plan/CookPlan'
import { useMealPlanning } from '../plan/flag'
import { ALL_RECIPES_PATH, DISCOVER_PATH, DiscoverRow } from './DiscoverPages'
import { useDiscover, useSavedBySource } from './discover'
import { useSavedRecipes } from './hooks'
import { RecipeCover, useRecipeIcon } from './look'
import { addMissingToList } from './match/addMissing'
import { requestIdeas } from './match/assist'
import { daysLabel } from './match/labels'
import type { MissingItem } from './match/missing'
import type { Kitchen, RankedRecipe } from './match/rank'
import { cookSections } from './match/sections'
import { useCookData } from './match/useKitchen'

/** "a", "a and b", "a, b and c". */
export const andList = (xs: string[]) =>
  xs.length <= 1 ? (xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs.at(-1)}`

const missingNames = (r: RankedRecipe) =>
  r.lines.filter((m) => m.status === 'missing').map((m) => m.line.name)

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)

/** Cook (architecture-ux-aplus §6): tonight's pick, what's ready, what's nearly ready, an idea. */
export function CookHomePage() {
  const { search } = useLocation()
  const data = useCookData()
  const [another, setAnother] = useState(0)
  const planning = useMealPlanning()
  // Old tab links (`/cook?tab=saved`) from before the Cook tab had a library.
  const tab = new URLSearchParams(search).get('tab')
  if (tab === 'saved') return <Navigate replace to="/cook/recipes" />
  if (tab === 'import') return <Navigate replace to="/cook/import" />
  if (tab === 'kitchen') return <Navigate replace to="/cook" />

  const s = data ? cookSections(data.ranked, another) : undefined
  const hero = (planTonight?: (recipeId: string, title: string) => void) => {
    const r = s?.tonight
    if (!data || !r) return null
    return (
      <TonightHero
        r={r}
        onList={data.onList.get(r.recipe.id) ?? []}
        onAnother={s.tonightChoices > 1 ? () => setAnother((n) => n + 1) : undefined}
        onPlan={planTonight && (() => planTonight(r.recipe.id, r.recipe.title))}
      />
    )
  }
  return (
    <Page
      title="Cook"
      actions={
        <Button asChild variant="secondary" size="icon" aria-label="Search recipes">
          <Link to="/cook/recipes">
            <Search aria-hidden />
          </Link>
        </Button>
      }
    >
      <Tip id="tip.recipes.kitchen" />
      {planning ? <CookPlan suggestion={hero} /> : hero()}
      {s && s.ready.length > 0 ? (
        <Section label="Ready now" hint="uses what’s going off" more="/cook/kitchen">
          <List aria-label="Ready now">
            {s.ready.map((r) => (
              <ReadyRow key={r.recipe.id} r={r} />
            ))}
          </List>
        </Section>
      ) : null}
      {data && s && s.missing.length > 0 ? (
        <Section label="Missing a couple">
          <List aria-label="Missing a couple">
            {s.missing.map((r) => (
              <MissingRow
                key={r.recipe.id}
                r={r}
                kitchen={data.kitchen}
                pending={data.pending.get(r.recipe.id) ?? []}
              />
            ))}
          </List>
        </Section>
      ) : null}
      {s ? <IdeaSection idea={s.idea} /> : null}
      <DiscoverSection />
      <Library />
    </Page>
  )
}

function Section({
  label,
  hint,
  more,
  children,
}: {
  label: string
  hint?: string
  more?: string
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      <div className="flex items-baseline gap-2 px-1">
        <h2 className="t-label m-0 text-ink-muted">{label}</h2>
        {hint ? <span className="flex-1 text-[13px] text-ink-muted">{hint}</span> : null}
        {more ? (
          <Link
            to={more}
            className="ml-auto text-[13px] font-semibold text-brand no-underline"
            aria-label={`See all: ${label}`}
          >
            See all
          </Link>
        ) : null}
      </div>
      {children}
    </section>
  )
}

function TonightHero({
  r,
  onList,
  onAnother,
  onPlan,
}: {
  r: RankedRecipe
  onList: string[]
  onAnother?: () => void
  onPlan?: () => void
}) {
  const icon = useRecipeIcon(r.version)
  const uses = r.soon
    .filter((u) => u.urgency > 0)
    .slice(0, 2)
    .map((u) => u.product.name.toLowerCase())
  const meta = [
    r.recipe.totalMinutes ? `${r.recipe.totalMinutes} min` : '',
    uses.length ? `uses ${andList(uses)} before ${uses.length > 1 ? 'they turn' : 'it turns'}` : '',
  ].filter(Boolean)
  return (
    <article
      aria-label="Tonight"
      className="relative flex flex-col overflow-hidden rounded-lg bg-surface shadow-card"
    >
      <div className="relative">
        <RecipeCover
          recipeId={r.recipe.id}
          coverBlob={r.recipe.coverBlob}
          w={512}
          alt=""
          icon={icon}
          size={64}
          className="h-[150px] w-full rounded-none"
        />
        <Badge tone="soon" className="absolute top-3 left-3">
          <Clock aria-hidden />
          {onPlan ? 'Tonight, suggested' : 'Tonight'}
        </Badge>
      </div>
      <div className="flex flex-col gap-2.5 p-4">
        <h2 className="m-0 font-display text-[22px] leading-[28px]">
          <Link
            to={`/recipes/${r.recipe.id}`}
            className="text-ink no-underline after:absolute after:inset-0 after:content-['']"
          >
            {r.recipe.title}
          </Link>
        </h2>
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-ink-muted">
          <Badge tone={r.missing === 0 ? 'fresh' : 'neutral'}>
            <Check aria-hidden />
            Have {r.have + r.sub} of {r.required}
          </Badge>
          {meta.length ? <span>{meta.join(' · ')}</span> : null}
        </div>
        {onList.length ? (
          <p className="m-0 flex items-center gap-2 text-[13px] text-ink-muted">
            <ListIcon aria-hidden className="size-4 shrink-0 text-brand" />
            {capitalize(andList(onList))} {onList.length > 1 ? 'are' : 'is'} already on the List
          </p>
        ) : null}
        {/* Above the card's link so the buttons stay tappable. */}
        <div className="relative z-10 flex flex-wrap gap-2">
          <Button asChild className="flex-1">
            <Link to={`/recipes/${r.recipe.id}/cook`}>
              <ChefHat aria-hidden />
              Cook this
            </Link>
          </Button>
          {onPlan ? (
            <Button variant="secondary" className="flex-1" onClick={onPlan}>
              Plan for tonight
            </Button>
          ) : null}
          {onAnother ? (
            <Button variant="ghost" onClick={onAnother}>
              Another
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  )
}

function RowCover({ r }: { r: RankedRecipe }) {
  const icon = useRecipeIcon(r.version)
  return (
    <RecipeCover
      recipeId={r.recipe.id}
      coverBlob={r.recipe.coverBlob}
      w={256}
      alt=""
      icon={icon}
      size={22}
      className="size-full rounded-[10px]"
    />
  )
}

function ReadyRow({ r }: { r: RankedRecipe }) {
  const top = r.soon[0]
  return (
    <ListItem
      asChild
      leading={<RowCover r={r} />}
      title={r.recipe.title}
      subtitle={
        <span className="flex items-center gap-2">
          {top && top.urgency > 0 ? (
            <Badge tone={top.days !== null && top.days < 0 ? 'expired' : 'soon'}>
              {top.product.name.toLowerCase()} {daysLabel(top.days)}
            </Badge>
          ) : (
            <Badge tone="fresh">have all</Badge>
          )}
          {r.recipe.totalMinutes ? <span>{r.recipe.totalMinutes} min</span> : null}
        </span>
      }
      trailing={<ChevronRight className="size-4 text-ink-muted" aria-hidden />}
    >
      <Link to={`/recipes/${r.recipe.id}`} />
    </ListItem>
  )
}

function MissingRow({
  r,
  kitchen,
  pending,
}: {
  r: RankedRecipe
  kitchen: Kitchen
  pending: MissingItem[]
}) {
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    try {
      const res = await addMissingToList(kitchen, r)
      if (res?.added)
        toast({
          title: `${res.added} added to ${res.list.name} for ${r.recipe.title}`,
          tone: 'success',
          action: { label: 'Open list', onClick: () => navigate('/') },
        })
    } finally {
      setBusy(false)
    }
  }
  return (
    <li className="flex items-center gap-3 px-4 py-[11px]">
      <span className="flex size-[38px] shrink-0 items-center justify-center overflow-hidden rounded-[10px]">
        <RowCover r={r} />
      </span>
      <Link
        to={`/recipes/${r.recipe.id}`}
        className="flex min-w-0 flex-1 flex-col text-ink no-underline"
      >
        <span className="truncate font-semibold">{r.recipe.title}</span>
        <span className="text-[13px] leading-5 text-ink-muted">
          Missing {andList(missingNames(r).map((n) => n.toLowerCase()))}
        </span>
      </Link>
      {pending.length > 0 ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={busy}
          onClick={() => void add()}
          aria-label={`Add ${pending.length} to List for ${r.recipe.title}`}
        >
          <Plus aria-hidden />
          Add {pending.length}
        </Button>
      ) : (
        <Badge tone="brand">
          <Check aria-hidden />
          On List
        </Badge>
      )}
    </li>
  )
}

function IdeaSection({ idea }: { idea: RankedRecipe | undefined }) {
  const [busy, setBusy] = useState(false)
  if (!idea)
    return (
      <Button
        variant="secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          await requestIdeas()
          setBusy(false)
        }}
      >
        <Sparkles aria-hidden />
        {busy ? 'Thinking…' : 'Get an idea for what’s left'}
      </Button>
    )
  const uses = idea.lines
    .filter((m) => m.status === 'have' || m.status === 'sub')
    .slice(0, 3)
    .map((m) => {
      const soon = (m.status === 'have' ? m.stock : m.subStock).find((u) => u.urgency > 0)
      return soon ? `${m.line.name} (${daysLabel(soon.days)})` : m.line.name
    })
  return (
    <Section label="Idea for what’s left">
      <List aria-label="Idea for what’s left">
        <li className="flex items-center gap-3 px-4 py-[11px]">
          <span className="grid size-[38px] shrink-0 place-items-center rounded-[10px] bg-brand-soft text-brand [&_svg]:size-[20px]">
            <Sparkles aria-hidden />
          </span>
          <Link
            to={`/recipes/${idea.recipe.id}`}
            className="flex min-w-0 flex-1 flex-col text-ink no-underline"
          >
            <span className="truncate font-semibold">{idea.recipe.title}</span>
            {uses.length ? (
              <span className="text-[13px] leading-5 text-ink-muted">Uses {uses.join(', ')}</span>
            ) : null}
          </Link>
          <Button
            size="icon"
            variant="ghost"
            aria-label={`Dismiss idea ${idea.recipe.title}`}
            onClick={() => {
              void dispatch('recipe.delete', { id: idea.recipe.id })
              toast({ title: 'Idea dismissed', description: 'It won’t be suggested again.' })
            }}
          >
            <X aria-hidden />
          </Button>
        </li>
      </List>
    </Section>
  )
}

/** This week's new recipes, until they're saved or dismissed. Hidden offline or when there are none. */
function DiscoverSection() {
  const { data } = useDiscover()
  const saved = useSavedBySource()
  const fresh = (data ?? []).filter((r) => !saved.has(r.pageUrl)).slice(0, 3)
  if (fresh.length === 0) return null
  return (
    <Section label="Discover" hint="new every week" more={DISCOVER_PATH}>
      <List aria-label="Discover">
        {fresh.map((r) => (
          <DiscoverRow key={r.id} r={r} saved={false} />
        ))}
      </List>
    </Section>
  )
}

function Library() {
  const saved = useSavedRecipes()
  const chevron = <ChevronRight className="size-4 text-ink-muted" aria-hidden />
  return (
    <Section label="Library">
      <List aria-label="Library">
        <ListItem
          asChild
          leading={<BookOpen />}
          title="My recipes"
          trailing={
            <span className="flex items-center gap-2 text-[13px] text-ink-muted">
              {saved.length || null}
              {chevron}
            </span>
          }
        >
          <Link to="/cook/recipes" />
        </ListItem>
        <ListItem
          asChild
          leading={<LibraryBig />}
          title="All recipes"
          subtitle="Browse hundreds, save the best"
          trailing={chevron}
        >
          <Link to={ALL_RECIPES_PATH} />
        </ListItem>
        <ListItem
          asChild
          leading={<Link2 />}
          title="Import from a link or Instagram"
          trailing={chevron}
        >
          <Link to="/cook/import" />
        </ListItem>
        <ListItem asChild leading={<History />} title="Cooked lately" trailing={chevron}>
          <Link to="/cook/cooked" />
        </ListItem>
        <ListItem
          asChild
          leading={<Users />}
          title="Community recipes"
          subtitle="Shared by others on Stockpot"
          trailing={chevron}
        >
          <Link to="/cook/community" />
        </ListItem>
      </List>
    </Section>
  )
}
