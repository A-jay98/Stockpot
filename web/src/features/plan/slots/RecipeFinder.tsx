import { Link2, Mic, Plus, Search, Sparkles } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { api, unwrap } from '../../../api/client'
import { db } from '../../../offline/db'
import { dispatch } from '../../../offline/outbox'
import type { Meal } from '../../../offline/replica'
import { Button, Field, List, ListItem, Sheet, SheetContent, Textarea, toast } from '../../../ui'
import { type CatalogueItem, useCatalogue } from '../../recipes/catalogue'
import { saveDiscover, useSavedBySource } from '../../recipes/discover'
import { useSavedRecipes } from '../../recipes/hooks'
import type { NewRecipeState } from '../../recipes/RecipeEditor'
import { draftRecipes, type MealRecipeDraft, whyNot } from '../assist'
import { byName } from '../match'

type View = 'find' | 'describe'

const editorState = (d: MealRecipeDraft, mealId: string): NewRecipeState => ({
  mealId,
  draft: {
    title: d.title,
    subtitle: d.subtitle,
    servings: d.servings ? String(d.servings) : '',
    minutes: d.totalMinutes ? String(d.totalMinutes) : '',
    ingredients: d.ingredients.join('\n'),
    steps: d.steps.length ? d.steps.map((text) => ({ text })) : [{ text: '' }],
  },
})

/** "Want a recipe for it?" on a typed meal: find one, describe it, or import a link or photo. */
export function RecipeFinder({ meal }: { meal: Meal; entryId: string }) {
  const [view, setView] = useState<View>()
  const navigate = useNavigate()
  const close = () => setView(undefined)
  return (
    <section aria-label="Want a recipe for it?" className="flex flex-col gap-2">
      <h3 className="m-0 text-[13px] font-semibold text-ink-muted">Want a recipe for it?</h3>
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" size="sm" onClick={() => setView('find')}>
          <Search aria-hidden />
          Find one
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setView('describe')}>
          <Mic aria-hidden />
          Describe it
        </Button>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => navigate(`/cook/import?meal=${meal.id}`)}
        >
          <Link2 aria-hidden />
          Link or photo
        </Button>
      </div>
      <Sheet open={view !== undefined} onOpenChange={(open) => !open && close()}>
        {view === 'find' && <FindSheet meal={meal} onDone={close} />}
        {view === 'describe' && <DescribeSheet meal={meal} />}
      </Sheet>
    </section>
  )
}

function Heading({ children }: { children: ReactNode }) {
  return <h3 className="m-0 text-[13px] font-semibold text-ink-muted">{children}</h3>
}

/** Attaches a saved recipe to the meal; the planned days don't move. */
async function attach(meal: Meal, recipeId: string, title: string) {
  // Undo goes back to the old recipe only if it still exists; a deleted one can't be attached.
  const before = meal.recipeId && (await db.recipe.get(meal.recipeId)) ? meal.recipeId : null
  await dispatch('meal.set_recipe', { mealId: meal.id, recipeId })
  toast({
    title: `${title} added to ${meal.name}.`,
    tone: 'success',
    action: {
      label: 'Undo',
      onClick: () => void dispatch('meal.set_recipe', { mealId: meal.id, recipeId: before }),
    },
  })
}

function FindSheet({ meal, onDone }: { meal: Meal; onDone: () => void }) {
  const saved = useSavedRecipes()
  const catalogue = useCatalogue()
  const savedBySource = useSavedBySource()
  const [busy, setBusy] = useState(false)

  const mine = useMemo(() => byName(meal.name, saved ?? []), [meal.name, saved])
  const others = useMemo(
    () =>
      byName(
        meal.name,
        (catalogue.data ?? []).filter((r) => !savedBySource.has(r.pageUrl)),
      ),
    [meal.name, catalogue.data, savedBySource],
  )

  const pick = async (id: string, title: string) => {
    await attach(meal, id, title)
    onDone()
  }

  // An All recipes one is saved to My recipes first.
  const pickOther = async (r: CatalogueItem) => {
    setBusy(true)
    try {
      const full = await unwrap(api.GET('/v1/discover/{id}', { params: { path: { id: r.id } } }))
      await pick(await saveDiscover(full), r.title)
    } catch {
      toast({ title: "Couldn't fetch that recipe. Nothing changed.", tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <SheetContent title={`Recipes for ${meal.name}`}>
      {mine.length + others.length > 0 ? (
        <section className="flex flex-col gap-2">
          <Heading>Already in Stockpot</Heading>
          <List aria-label="Already in Stockpot">
            {mine.map((r) => (
              <Row
                key={r.id}
                title={r.title}
                subtitle="My recipes"
                onClick={() => pick(r.id, r.title)}
              />
            ))}
            {others.map((r) => (
              <Row
                key={r.id}
                title={r.title}
                subtitle="All recipes"
                disabled={busy}
                onClick={() => pickOther(r)}
              />
            ))}
          </List>
        </section>
      ) : (
        <p className="t-body-sm m-0 text-ink-muted">
          Nothing by that name in My recipes{catalogue.data ? ' or All recipes' : ''}.
        </p>
      )}
      <AiSuggestions meal={meal} />
    </SheetContent>
  )
}

function AiSuggestions({ meal }: { meal: Meal }) {
  const navigate = useNavigate()
  const [state, setState] = useState<MealRecipeDraft[] | 'busy' | { failed: string }>()

  const ask = async () => {
    setState('busy')
    try {
      const drafts = await draftRecipes({
        name: meal.name,
        keyItems: meal.keyItems.map((i) => i.name),
      })
      setState(drafts.length ? drafts : { failed: 'No suggestions this time.' })
    } catch (err) {
      setState({ failed: `${whyNot(err)} Describe it or add a link instead.` })
    }
  }

  const drafts = Array.isArray(state) ? state : null
  return (
    <section className="flex flex-col gap-2">
      <Heading>AI suggestions</Heading>
      {drafts ? (
        <>
          <List aria-label="AI suggestions">
            {drafts.map((d, i) => (
              <Row
                // biome-ignore lint/suspicious/noArrayIndexKey: two drafts can share a title
                key={i}
                leading={<Sparkles aria-hidden />}
                title={d.title}
                subtitle={[d.totalMinutes ? `${d.totalMinutes} min` : '', d.subtitle]
                  .filter(Boolean)
                  .join(' · ')}
                onClick={() => navigate('/recipes/new', { state: editorState(d, meal.id) })}
              />
            ))}
          </List>
          <p className="t-body-sm m-0 text-ink-muted">
            Pick one to check and save it. Your key items stay on the List.
          </p>
        </>
      ) : (
        <>
          {state && state !== 'busy' && !Array.isArray(state) && (
            <p role="status" className="t-body-sm m-0 text-ink-muted">
              {state.failed}
            </p>
          )}
          <Button variant="secondary" disabled={state === 'busy'} onClick={ask}>
            <Sparkles aria-hidden />
            {state === 'busy' ? 'Thinking…' : 'Suggest two recipes'}
          </Button>
        </>
      )}
    </section>
  )
}

function Row({
  leading,
  title,
  subtitle,
  disabled,
  onClick,
}: {
  leading?: ReactNode
  title: string
  subtitle: string
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <ListItem
      asChild
      leading={leading}
      title={title}
      subtitle={subtitle}
      trailing={<Plus className="size-5 text-ink-muted" aria-hidden />}
    >
      <button
        type="button"
        className="cursor-pointer border-0 bg-transparent"
        disabled={disabled}
        onClick={onClick}
      />
    </ListItem>
  )
}

function DescribeSheet({ meal }: { meal: Meal }) {
  const navigate = useNavigate()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  // Closing the sheet cancels: a late answer must not pull the user into the editor.
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  const submit = async () => {
    setBusy(true)
    const description = text.trim()
    // Without AI the words are kept: the editor opens with them in the notes.
    let state: NewRecipeState = { mealId: meal.id, draft: { title: meal.name, notes: description } }
    try {
      const [draft] = await draftRecipes({
        name: meal.name,
        keyItems: meal.keyItems.map((i) => i.name),
        description,
      })
      if (!open.current) return
      if (draft) state = editorState(draft, meal.id)
      else toast({ title: "AI couldn't turn that into a recipe. Your words are in the notes." })
    } catch (err) {
      if (!open.current) return
      toast({ title: `${whyNot(err)} Your description is in the notes.`, tone: 'error' })
    }
    navigate('/recipes/new', { state })
  }

  return (
    <SheetContent
      title="How do you make it?"
      description="Say it the way you’d tell a friend. AI turns it into a recipe, and you check it before it’s saved."
    >
      <Field label={`How you make ${meal.name}`}>
        {(p) => (
          <Textarea
            {...p}
            rows={5}
            maxLength={2000}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Boil the pasta, make a sauce with butter, milk and cheddar, mix, then 15 minutes in the oven…"
          />
        )}
      </Field>
      <Button block disabled={busy || text.trim() === ''} onClick={submit}>
        <Sparkles aria-hidden />
        {busy ? 'Thinking…' : 'Turn into a recipe'}
      </Button>
    </SheetContent>
  )
}
