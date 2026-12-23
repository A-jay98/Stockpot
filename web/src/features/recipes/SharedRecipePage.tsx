import { useLiveQuery } from 'dexie-react-hooks'
import { BookmarkPlus, LogIn } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { v7 } from 'uuid'
import { Lockup } from '../../app/Logo'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import { Badge, Button } from '../../ui'
import { useMe } from '../auth/session'
import { rawLines } from './commands'
import { groupLines, Section, StepsSection } from './parts'
import { decodeShare, type SharedRecipe } from './share'
import { formatMinutes } from './slots/SavedTab'

/**
 * `/r#…`: a recipe someone shared as a link. Anyone can read it; signed-in members save a copy
 * into their household (a new recipe, version 1) and the server parses and matches its lines.
 */
export function SharedRecipePage() {
  const { hash } = useLocation()
  const [shared, setShared] = useState<SharedRecipe | null | undefined>(undefined)
  useEffect(() => {
    let live = true
    setShared(undefined)
    void decodeShare(hash).then((r) => live && setShared(r))
    return () => {
      live = false
    }
  }, [hash])
  useEffect(() => {
    document.title = shared ? `${shared.title} · Stockpot` : 'Shared recipe · Stockpot'
  }, [shared])

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-[640px] flex-col gap-4 px-4 pt-safe-top pb-8">
      <Link to="/" aria-label="Stockpot home" className="pt-4">
        <Lockup />
      </Link>
      {shared === undefined ? (
        <div aria-busy="true" className="min-h-40" />
      ) : shared === null ? (
        <>
          <h1 className="t-title-lg m-0">Can't open this recipe</h1>
          <p className="t-body m-0 text-ink-muted">
            The link looks cut off or damaged. Ask for it again, and copy the whole link.
          </p>
        </>
      ) : (
        <RecipePreview recipe={shared} label="Shared recipe" action={<SaveBar recipe={shared} />} />
      )}
    </main>
  )
}

/** A recipe that isn't in the library yet (a share link or a public recipe), with `action` to save it. */
export function RecipePreview({
  recipe: r,
  label,
  byline,
  action,
  ingredients,
  titleAs: Title = 'h1',
}: {
  recipe: SharedRecipe
  label: string
  /** h2 under a page that has its own h1. */
  titleAs?: 'h1' | 'h2'
  byline?: ReactNode
  action: ReactNode
  /** The ingredients section, for recipes whose lines are already parsed and matched. */
  ingredients?: ReactNode
}) {
  const meta = [
    r.subtitle,
    r.totalMinutes ? formatMinutes(r.totalMinutes) : null,
    r.servings ? `${r.servings} ${r.servings === 1 ? 'portion' : 'portions'}` : null,
  ].filter(Boolean)
  const lines = rawLines(r.ingredients)
  let host: string | null = null
  try {
    host = r.sourceUrl ? new URL(r.sourceUrl).hostname.replace(/^www\./, '') : null
  } catch {
    host = null
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <span className="t-label text-brand">{label}</span>
        <Title className="t-title-lg m-0 text-[26px] leading-8">{r.title}</Title>
        {byline}
        {meta.length ? <p className="t-body-sm m-0 text-ink-muted">{meta.join(' · ')}</p> : null}
        {r.tags?.length || host ? (
          <div className="flex flex-wrap gap-1.5">
            {host && r.sourceUrl ? (
              <a href={r.sourceUrl} target="_blank" rel="noreferrer noopener nofollow">
                <Badge tone="neutral">{host}</Badge>
              </a>
            ) : null}
            {r.tags?.map((t) => (
              <Badge key={t} tone="neutral">
                {t}
              </Badge>
            ))}
          </div>
        ) : null}
      </div>

      {action}

      {ingredients ?? (
        <Section title="Ingredients">
          {lines.length === 0 ? (
            <p className="t-body-sm m-0 text-ink-muted">No ingredients listed.</p>
          ) : (
            groupLines(lines).map((g) => (
              <div key={`${g.group}-${g.lines[0]?.line_id}`} className="flex flex-col gap-1.5">
                {g.group ? <h3 className="t-body-sm m-0 px-0.5 font-semibold">{g.group}</h3> : null}
                <ul className="m-0 list-none rounded-lg bg-surface p-0 py-1 shadow-card [&>li+li]:border-t [&>li+li]:border-border">
                  {g.lines.map((l) => (
                    <li key={l.line_id} className="t-body px-4 py-2.5">
                      {l.raw}
                    </li>
                  ))}
                </ul>
              </div>
            ))
          )}
        </Section>
      )}
      <StepsSection steps={r.steps} />
      {r.notes ? (
        <Section title="Notes">
          <p className="t-body m-0 whitespace-pre-line rounded-lg bg-surface p-4 shadow-card">
            {r.notes}
          </p>
        </Section>
      ) : null}
    </>
  )
}

function SaveBar({ recipe: r }: { recipe: SharedRecipe }) {
  const me = useMe()
  const { pathname, hash } = useLocation()
  const navigate = useNavigate()
  const [busy, setBusy] = useState(false)
  const signedIn = !!me.data
  const title = r.title.toLowerCase()
  // Same title already in the library: say so, but still allow a second copy.
  const existing = useLiveQuery(
    () => (signedIn ? db.recipe.filter((x) => x.title.toLowerCase() === title).first() : undefined),
    [signedIn, title],
  )

  if (me.isPending) return <div aria-busy="true" className="h-11" />
  if (!signedIn)
    return (
      <div className="flex items-center gap-3 rounded-lg bg-brand-soft p-3">
        <p className="t-body-sm m-0 flex-1">Sign in to Stockpot to save this to your recipes.</p>
        <Button asChild size="sm">
          <Link to={`/login?next=${encodeURIComponent(pathname + hash)}`}>
            <LogIn aria-hidden />
            Sign in
          </Link>
        </Button>
      </div>
    )

  async function save() {
    setBusy(true)
    try {
      const id = v7()
      await dispatch('recipe.create', {
        id,
        versionId: v7(),
        sourceKind: r.sourceUrl ? 'url' : 'manual',
        sourceUrl: r.sourceUrl ?? null,
        subtitle: r.subtitle ?? null,
        tags: r.tags ?? [],
        title: r.title,
        servings: r.servings ?? null,
        totalMinutes: r.totalMinutes ?? null,
        ingredients: r.ingredients,
        steps: r.steps,
        notes: r.notes ?? null,
      })
      navigate(`/recipes/${id}`, { replace: true })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {existing ? (
        <p className="t-body-sm m-0 text-ink-muted">
          You already have <Link to={`/recipes/${existing.id}`}>{existing.title}</Link>. Saving adds
          a second copy.
        </p>
      ) : null}
      <Button block onClick={save} disabled={busy}>
        <BookmarkPlus aria-hidden />
        Save to my recipes
      </Button>
    </div>
  )
}
