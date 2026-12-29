import { Plus, Utensils } from 'lucide-react'
import { type ReactNode, useMemo, useRef, useState } from 'react'
import { api, unwrap } from '../../api/client'
import { db } from '../../offline/db'
import { dispatch } from '../../offline/outbox'
import type { PlanSlot, StockItem } from '../../offline/replica'
import { Button, Input, List, ListItem, Segmented, Sheet, SheetContent, toast } from '../../ui'
import { useMe } from '../auth/session'
import { normalize, SCORE_TYPO, tokenScore, words } from '../catalog/suggest/text'
import {
  type CatalogueItem,
  filterCatalogue,
  indexCatalogue,
  useCatalogue,
} from '../recipes/catalogue'
import { saveDiscover, useSavedBySource } from '../recipes/discover'
import { RecipeTile } from '../recipes/look'
import { isLive } from '../recipes/match/rank'
import { planInto, type What } from './actions'
import { mealId, mealKey } from './keys'
import { andList, capitalise, SLOT_NAMES, weekday, when } from './labels'
import { entryDemand } from './logic/demand'
import { Pantry } from './logic/pantry'
import { type Candidate, ownCandidates, type Ranked, rankFor } from './logic/rank'
import { SLOTS, slotOver } from './logic/slots'
import type { PlanWorld } from './logic/world'
import { EntryTile, NOTE_ICONS } from './parts'
import type { PlanData } from './types'
import { loadWorld, usePlanWorld } from './usePlan'
import { missingNames } from './view'

type At = { date: string; slot: PlanSlot }
type Props = {
  plan: PlanData
  at: At | undefined
  onAt: (at: At) => void
  onNewMeal: (entryId: string) => void
  onClose: () => void
}

/** The Add sheet: what to make in a slot, by name, from the household's own or from All recipes. */
export function PickSheet({ at, ...props }: Props) {
  return (
    <Sheet open={!!at} onOpenChange={(open) => !open && props.onClose()}>
      {at && <Pick at={at} {...props} />}
    </Sheet>
  )
}

/** "You need feta and pasta." for a meal someone typed before. */
async function needs(entry: Parameters<typeof entryDemand>[2]): Promise<string> {
  const w = await loadWorld()
  const { light, lines } = entryDemand(w, Pantry.of(w), entry)
  const missing = light ? missingNames(lines) : []
  return missing.length ? `You need ${andList(missing)}.` : ''
}

/** Portions waiting in the freezer, one per item. */
function frozenPortions(w: PlanWorld): { item: StockItem; title: string }[] {
  const freezers = new Set(w.locations.filter((l) => l.kind === 'freezer').map((l) => l.id))
  return w.stock
    .filter((s) => isLive(s) && s.amountKind === 'portions' && freezers.has(s.locationId ?? ''))
    .flatMap((item) => {
      const name = w.products.get(item.productId)?.name.replace(/^leftover /i, '')
      return name ? [{ item, title: `${capitalise(name)} from the freezer` }] : []
    })
}

const matches = (query: string[], title: string) => {
  const t = words(normalize(title))
  return query.every((q) => t.some((w) => tokenScore(q, w) >= SCORE_TYPO))
}

function Pick({ plan, at, onAt, onNewMeal, onClose }: Omit<Props, 'at'> & { at: At }) {
  const world = usePlanWorld()
  const me = useMe().data
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const typed = text.trim()

  const own = useMemo(() => (world ? ownCandidates(world) : []), [world])
  const ranked = useMemo(
    () => (world ? rankFor(at, own, world, plan.now) : []),
    [world, own, at, plan.now],
  )

  const pick = async (what: What) => {
    onClose()
    await planInto(at.date, at.slot, what, plan.today, what.kind === 'cook' ? needs : undefined)
  }
  const pickOwn = (c: Candidate) =>
    pick({
      kind: 'cook',
      title: c.title,
      ...(c.source === 'meal' ? { mealId: c.id } : { recipeId: c.id }),
    })

  // A second Enter must not plan the meal twice while the first is still writing.
  const adding = useRef(false)
  const addTyped = async () => {
    const household = me?.activeHouseholdId
    if (!household || !typed || adding.current) return
    adding.current = true
    const id = mealId(household, typed)
    const known = await db.meal.get(id)
    await dispatch('meal.create', { id, name: typed.slice(0, 120) })
    const meal = await db.meal.get(id)
    if (!meal) return
    const entry = await planInto(
      at.date,
      at.slot,
      { kind: 'cook', title: meal.name, mealId: id },
      plan.today,
      needs,
    )
    // A new name opens its sheet, to offer key items.
    if (!known?.keyItems.length && !known?.recipeId) onNewMeal(entry)
    else onClose()
  }

  const catalogue = useCatalogue()
  const savedBySource = useSavedBySource()
  const index = useMemo(() => indexCatalogue(catalogue.data ?? []), [catalogue.data])
  const query = words(normalize(typed))
  const same = (title: string) => mealKey(title) === mealKey(typed)
  // An exact name goes first, so the cut-off never hides it.
  const exactFirst = <T extends { title: string }>(list: T[], limit: number) =>
    list.sort((a, b) => Number(same(b.title)) - Number(same(a.title))).slice(0, limit)
  const found = typed
    ? exactFirst(
        own
          .filter((c) => matches(query, c.title))
          .sort((a, b) => Number(b.source === 'meal') - Number(a.source === 'meal')),
        8,
      )
    : []
  const others =
    typed && navigator.onLine
      ? exactFirst(
          filterCatalogue(index, { q: typed, category: '', sort: 'az' }).filter(
            (r) => !savedBySource.has(r.pageUrl) && matches(query, r.title),
          ),
          5,
        )
      : []
  const exactOwn = found.find((c) => same(c.title))
  const exactOther = exactOwn ? undefined : others.find((r) => same(r.title))

  // An All recipes one is saved to My recipes first.
  const pickOther = async (r: CatalogueItem) => {
    setBusy(true)
    try {
      const full = await unwrap(api.GET('/v1/discover/{id}', { params: { path: { id: r.id } } }))
      await pick({ kind: 'cook', title: r.title, recipeId: await saveDiscover(full) })
    } catch {
      toast({ title: "Couldn't fetch that recipe. Nothing was planned.", tone: 'error' })
    } finally {
      setBusy(false)
    }
  }

  const submit = () => {
    if (exactOwn) return pickOwn(exactOwn)
    if (exactOther) return pickOther(exactOther)
    return addTyped()
  }

  const byId = new Map(ranked.map((r) => [r.candidate.id, r]))
  const best = ranked.filter((r) => r.candidate.source !== 'discover').slice(0, 5)
  const frozen = world ? frozenPortions(world) : []
  const day = at.date === plan.today ? 'Today' : weekday(at.date)

  return (
    <SheetContent title={day} className="md:min-h-[520px]">
      <Segmented<PlanSlot>
        aria-label="Meal"
        value={at.slot}
        onValueChange={(slot) =>
          !slotOver(at.date, slot, plan.now) && onAt({ date: at.date, slot })
        }
        options={SLOTS.map((s) => ({
          value: s,
          label: (
            <span className={slotOver(at.date, s, plan.now) ? 'opacity-45' : undefined}>
              {SLOT_NAMES[s]}
            </span>
          ),
        }))}
      />
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <Input
          aria-label="What are you making?"
          placeholder="What are you making?"
          autoComplete="off"
          enterKeyHint="done"
          maxLength={120}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
        <Button type="submit" size="icon" aria-label="Add as typed" disabled={!typed || busy}>
          <Plus aria-hidden />
        </Button>
      </form>

      {!typed ? (
        <>
          <div className="flex flex-wrap gap-2">
            <Pill
              icon={NOTE_ICONS.eating_out}
              onClick={() => pick({ kind: 'note', noteKind: 'eating_out', title: 'Eating out' })}
            >
              Eating out
            </Pill>
            <Pill
              icon={NOTE_ICONS.takeaway}
              onClick={() => pick({ kind: 'note', noteKind: 'takeaway', title: 'Takeaway' })}
            >
              Takeaway
            </Pill>
            {frozen.map(({ item, title }) => (
              <Pill
                key={item.id}
                icon={NOTE_ICONS.freezer}
                onClick={() =>
                  pick({ kind: 'note', noteKind: 'freezer', title, stockItemId: item.id })
                }
              >
                {title}
              </Pill>
            ))}
          </div>
          {best.length > 0 && (
            <section className="flex flex-col gap-2">
              <h3 className="m-0 text-[13px] font-semibold text-ink-muted">
                Fits {when(at.date, at.slot, plan.today)} best
              </h3>
              <List aria-label="Best fits">
                {best.map((r) => (
                  <OwnRow
                    key={r.candidate.id}
                    world={world}
                    c={r.candidate}
                    ranked={r}
                    onClick={() => pickOwn(r.candidate)}
                  />
                ))}
              </List>
            </section>
          )}
        </>
      ) : (
        <List aria-label="Matches">
          {found.map((c) => (
            <OwnRow
              key={c.id}
              world={world}
              c={c}
              ranked={byId.get(c.id)}
              onClick={() => pickOwn(c)}
            />
          ))}
          {others.map((r) => (
            <Row
              key={r.id}
              leading={<RecipeTile recipeId={r.id} icon={null} size={20} className="size-full" />}
              title={r.title}
              subtitle="All recipes"
              disabled={busy}
              onClick={() => pickOther(r)}
            />
          ))}
          {!exactOwn && !exactOther && (
            <Row
              leading={<Utensils aria-hidden />}
              title={typed}
              subtitle="New meal, just the name"
              onClick={addTyped}
            />
          )}
        </List>
      )}
    </SheetContent>
  )
}

function Pill({
  icon: Icon,
  onClick,
  children,
}: {
  icon: typeof Plus
  onClick: () => void
  children: ReactNode
}) {
  return (
    <Button variant="secondary" size="sm" className="rounded-full" onClick={onClick}>
      <Icon aria-hidden />
      {children}
    </Button>
  )
}

function OwnRow({
  world,
  c,
  ranked,
  onClick,
}: {
  world: PlanWorld | undefined
  c: Candidate
  ranked: Ranked | undefined
  onClick: () => void
}) {
  const reasons = ranked ? ranked.reasons : ['Already planned']
  const meta = [
    c.minutes ? `${c.minutes} min` : '',
    ...(c.source === 'meal' ? ['Your meal', ...reasons.slice(-1)] : reasons),
  ]
  const isMeal = c.source === 'meal'
  return (
    <Row
      leading={
        <EntryTile
          world={world}
          entry={{
            id: c.id,
            kind: 'cook',
            noteKind: null,
            mealId: isMeal ? c.id : null,
            recipeId: isMeal ? null : c.id,
          }}
          size={20}
          className="size-full rounded-[10px]"
        />
      }
      title={c.title}
      subtitle={meta.filter(Boolean).join(' · ')}
      onClick={onClick}
    />
  )
}

function Row({
  leading,
  title,
  subtitle,
  disabled,
  onClick,
}: {
  leading: ReactNode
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
