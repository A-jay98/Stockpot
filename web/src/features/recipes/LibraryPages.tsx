import { ArrowLeft, ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { Link, useSearchParams } from 'react-router'
import { Page } from '../../app/Page'
import { Button, List, ListItem, Segmented } from '../../ui'
import { Tip } from '../onboarding'
import { useSavedRecipes } from './hooks'
import { RecipeCover } from './look'
import { AllTab } from './slots/AllTab'
import { ComingSoon } from './slots/ComingSoon'
import { ImportTab } from './slots/ImportTab'
import { KitchenTab } from './slots/KitchenTab'
import { cookedText, SavedTab } from './slots/SavedTab'

/** A page under Cook, with a way back to it. */
function CookSubPage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Page
      title={title}
      actions={
        <Button asChild variant="secondary" size="icon" aria-label="Back to Cook">
          <Link to="/cook">
            <ArrowLeft aria-hidden />
          </Link>
        </Button>
      }
    >
      {children}
    </Page>
  )
}

const showOptions: { value: 'mine' | 'all'; label: string }[] = [
  { value: 'mine', label: 'My recipes' },
  { value: 'all', label: 'All recipes' },
]

/**
 * Cook → Recipes: the household's saved library, or (`?show=all`) every recipe from the free
 * sources to save from.
 */
export function RecipesPage() {
  const [params, setParams] = useSearchParams()
  const show = params.get('show') === 'all' ? 'all' : 'mine'
  return (
    <CookSubPage title="Recipes">
      <Tip id="tip.recipes.all" />
      <Segmented
        value={show}
        onValueChange={(v) => setParams(v === 'all' ? { show: 'all' } : {}, { replace: true })}
        options={showOptions}
        aria-label="Which recipes"
      />
      {show === 'all' ? <AllTab /> : <SavedTab />}
    </CookSubPage>
  )
}

/** Cook → Import from a link, a reel, a photo or pasted text (also the PWA share target). */
export function ImportPage() {
  return (
    <CookSubPage title="Import">
      <ImportTab />
    </CookSubPage>
  )
}

/** Cook → Ready now → See all: every saved recipe and idea ranked by the kitchen. */
export function KitchenMatchesPage() {
  return (
    <CookSubPage title="From your kitchen">
      <KitchenTab />
    </CookSubPage>
  )
}

/** Cook → Cooked lately: saved recipes by when they were last cooked. */
export function CookedLatelyPage() {
  const cooked = useSavedRecipes()
    .filter((r) => r.lastCookedAt)
    .sort((a, b) => (b.lastCookedAt ?? '').localeCompare(a.lastCookedAt ?? ''))
  return (
    <CookSubPage title="Cooked lately">
      {cooked.length === 0 ? (
        <ComingSoon>
          Nothing cooked yet. Tap “I cooked this” on a recipe and it shows here.
        </ComingSoon>
      ) : (
        <List aria-label="Cooked lately">
          {cooked.map((r) => (
            <ListItem
              key={r.id}
              asChild
              leading={
                <RecipeCover
                  recipeId={r.id}
                  coverBlob={r.coverBlob}
                  w={256}
                  alt=""
                  icon={null}
                  size={19}
                  className="size-full rounded-[10px]"
                />
              }
              title={r.title}
              subtitle={`${lastCooked(r.lastCookedAt ?? '')} · ${cookedText(r.cookedCount)}`}
              trailing={<ChevronRight className="size-5 text-ink-muted" aria-hidden />}
            >
              <Link to={`/recipes/${r.id}`} />
            </ListItem>
          ))}
        </List>
      )}
    </CookSubPage>
  )
}

/** "Today", "Yesterday", "3 days ago", else the date. */
export function lastCooked(iso: string, now = new Date()): string {
  const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())
  const then = new Date(iso)
  const days = Math.round((day(now) - day(then)) / 86_400_000)
  if (days <= 0) return 'Today'
  if (days === 1) return 'Yesterday'
  if (days < 7) return `${days} days ago`
  return then.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
