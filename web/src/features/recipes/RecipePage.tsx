import { ArrowLeft, Bookmark, Pencil, Share, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router'
import { Page } from '../../app/Page'
import { dispatch } from '../../offline/outbox'
import type { Recipe, RecipeLine, RecipeVersion } from '../../offline/replica'
import { Badge, Button, toast } from '../../ui'
import { useMealPlanning } from '../plan/flag'
import { PlanRecipeButton } from '../plan/PlanRecipeButton'
import { CopiedChip, PublicSection } from './CommunityPages'
import { useOriginal, useRecipe, useRecipeVersion } from './hooks'
import { IngredientPicker } from './IngredientPicker'
import { isRtl } from './lang'
import { RecipeCover, useRecipeIcon } from './look'
import { LanguageToggle, OriginalBody, SourceChip, VersionBody, VersionTimeline } from './parts'
import { ScaleControl, ScaleNotes, scaleSearch, useScale, useScaledLines } from './ScaleControl'
import { sharedFrom, shareUrl } from './share'
import { ChatSection } from './slots/ChatSection'
import { CookButton } from './slots/CookButton'
import { CooksSection } from './slots/CooksSection'
import { MissingToListButton } from './slots/MissingToListButton'
import { formatMinutes } from './slots/SavedTab'

export { amountOf, groupLines } from './parts'

const NO_LINES: RecipeLine[] = []

/**
 * One recipe, read entirely from the replica so it works offline in the kitchen: hero, meta,
 * ingredients (tap a line to fix its match), method, notes, cooks, versions and chat. Content
 * edits go through the editor and always make a new version.
 */
export function RecipePage() {
  const { id } = useParams()
  const navigate = useNavigate()
  const recipe = useRecipe(id)
  const version = useRecipeVersion(recipe?.currentVersionId)
  const original = useOriginal(version)
  const icon = useRecipeIcon(version)
  const planning = useMealPlanning()
  const [showOriginal, setShowOriginal] = useState(false)
  const [picking, setPicking] = useState<RecipeLine | null>(null)
  const [scale, setScale] = useScale(version?.servings ?? recipe?.servings)
  const scaled = useScaledLines(version?.ingredients ?? NO_LINES, scale.factor)

  const back = (
    <Button asChild variant="secondary" size="icon" aria-label="Back to recipes">
      <Link to="/cook/recipes">
        <ArrowLeft aria-hidden />
      </Link>
    </Button>
  )
  if (recipe === undefined) return <Page title="Recipe" actions={back} />
  if (recipe === null)
    return (
      <Page title="Recipe" actions={back}>
        <p className="t-body-sm m-0 text-ink-muted">This recipe isn't here any more.</p>
      </Page>
    )

  const meta = [
    recipe.subtitle,
    recipe.totalMinutes ? formatMinutes(recipe.totalMinutes) : null,
    recipe.servings ? `${recipe.servings} ${recipe.servings === 1 ? 'portion' : 'portions'}` : null,
    version ? `version ${version.n}` : null,
  ].filter(Boolean)
  const viewingOriginal = showOriginal && original !== null

  return (
    <Page
      title={recipe.title}
      actions={
        <>
          {back}
          {version ? <ShareButton recipe={recipe} version={version} /> : null}
          <Button asChild variant="secondary" size="icon" aria-label="Edit recipe">
            <Link to={`/recipes/${recipe.id}/edit`}>
              <Pencil aria-hidden />
            </Link>
          </Button>
        </>
      }
    >
      <RecipeCover
        recipeId={recipe.id}
        coverBlob={recipe.coverBlob}
        w={1024}
        alt={`${recipe.title} cover photo`}
        icon={icon}
        size={48}
        className="-mt-1 h-[150px] w-full rounded-lg"
      />
      <div className="flex flex-col gap-2">
        {viewingOriginal ? (
          <p
            lang={original.lang}
            dir={isRtl(original.lang) ? 'rtl' : undefined}
            className="t-title m-0 text-[20px]"
          >
            {original.title}
          </p>
        ) : null}
        {meta.length ? <p className="t-body-sm m-0 text-ink-muted">{meta.join(' · ')}</p> : null}
        <div className="flex flex-wrap gap-1.5">
          {original ? (
            <LanguageToggle
              original={original}
              showOriginal={viewingOriginal}
              onToggle={setShowOriginal}
            />
          ) : null}
          <SourceChip recipe={recipe} />
          <CopiedChip recipe={recipe} />
          {recipe.tags.map((t) => (
            <Badge key={t} tone="neutral">
              {t}
            </Badge>
          ))}
        </div>
      </div>

      {planning ? <PlanRecipeButton recipeId={recipe.id} title={recipe.title} /> : null}

      {!recipe.saved ? (
        <div className="flex items-center gap-3 rounded-lg bg-brand-soft p-3">
          <p className="t-body-sm m-0 flex-1">
            An idea for what you have. Keep it in your library?
          </p>
          <Button
            size="sm"
            onClick={() => dispatch('recipe.update', { id: recipe.id, saved: true })}
          >
            <Bookmark aria-hidden />
            Save
          </Button>
          <Button
            size="sm"
            variant="ghost"
            aria-label="Dismiss idea"
            onClick={async () => {
              await dispatch('recipe.delete', { id: recipe.id })
              navigate('/cook', { replace: true })
            }}
          >
            <X aria-hidden />
          </Button>
        </div>
      ) : null}

      {version ? (
        <>
          {viewingOriginal ? (
            <OriginalBody original={original} />
          ) : (
            <VersionBody
              recipeId={recipe.id}
              version={version}
              onLine={setPicking}
              scaled={scale.factor === 1 ? undefined : scaled}
              ingredientsAction={
                version.ingredients.length ? (
                  <ScaleControl scale={scale} onChange={setScale} />
                ) : null
              }
              ingredientsNote={
                <ScaleNotes
                  recipeId={recipe.id}
                  versionId={version.id}
                  scale={scale}
                  steps={version.steps}
                  lines={[...scaled.values()]}
                  onReset={() => setScale(null)}
                />
              }
            />
          )}
          <CooksSection recipeId={recipe.id} versionId={version.id} />
          <VersionTimeline recipe={recipe} />
          <PublicSection recipe={recipe} />
          <ChatSection recipeId={recipe.id} versionId={version.id} />
          <div className="sticky bottom-[calc(76px+env(safe-area-inset-bottom))] z-20 -mx-4 flex gap-2.5 border-t border-border bg-bg px-4 py-3 empty:hidden md:bottom-0 md:-mx-8 md:px-8 *:flex-1 md:*:flex-none md:justify-end">
            <MissingToListButton
              recipeId={recipe.id}
              versionId={version.id}
              factor={scale.factor}
            />
            <CookButton recipeId={recipe.id} versionId={version.id} search={scaleSearch(scale)} />
          </div>
          <IngredientPicker
            versionId={version.id}
            line={picking}
            onOpenChange={(open) => !open && setPicking(null)}
          />
        </>
      ) : null}
    </Page>
  )
}

/**
 * Shares the current version as a self-contained link (see share.ts): the system share sheet where
 * there is one, else the clipboard. Photos stay behind. The link is built ahead of the tap: iOS
 * only allows share and clipboard calls straight from the gesture.
 */
function ShareButton({ recipe, version }: { recipe: Recipe; version: RecipeVersion }) {
  const [url, setUrl] = useState<string>()
  useEffect(() => {
    let live = true
    setUrl(undefined)
    void shareUrl(sharedFrom(recipe, version)).then((u) => live && setUrl(u))
    return () => {
      live = false
    }
  }, [recipe, version])

  async function share(link: string) {
    if (navigator.share) {
      try {
        await navigator.share({ title: version.title, url: link })
        return
      } catch (e) {
        if (e instanceof DOMException && e.name === 'AbortError') return
      }
    }
    try {
      await navigator.clipboard.writeText(link)
      toast({
        tone: 'success',
        title: 'Link copied',
        description: 'Anyone with the link can see this recipe and save a copy. Photos stay here.',
      })
    } catch {
      toast({ tone: 'error', title: "Couldn't copy the link" })
    }
  }
  return (
    <Button
      variant="secondary"
      size="icon"
      aria-label="Share recipe"
      disabled={!url}
      onClick={() => url && void share(url)}
    >
      <Share aria-hidden />
    </Button>
  )
}
