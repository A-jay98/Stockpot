import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Plus,
  Repeat,
  Shuffle,
  Snowflake,
  Sparkles,
  X,
} from 'lucide-react'
import { useEffect, useRef } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import { Page } from '../../app/Page'
import type { PlanEntry, PlanSlot } from '../../offline/replica'
import { Badge, Button, cn } from '../../ui'
import { useMe } from '../auth/session'
import { initials, type Member, useMembers } from '../household/members'
import { addDays } from '../inventory/dates'
import { Tip } from '../onboarding'
import { RecipeCover } from '../recipes/look'
import { Avatar } from '../shopping/list/ListParts'
import { dayOfMonth, plural, SLOT_NAMES, weekday } from './labels'
import { derive } from './logic/derive'
import { daysFrom, slotKey, slotOver, visibleSlots } from './logic/slots'
import { resolveEntry } from './logic/world'
import { EntryTile, NeedChip } from './parts'
import { usePlanSheets } from './sheets'
import { AutoPlan } from './slots/AutoPlan'
import { ShopBar } from './slots/ShopBar'
import type { DraftControls, PlanData, PlanDraft } from './types'
import { usePlan } from './usePlan'
import { entryLines, entryTitle, minutesOf, thawOf } from './view'

/** `/cook/plan`: seven days at a time, starting today. */
export function PlanPage() {
  const plan = usePlan()
  if (!plan) return <Page title="Plan" />
  return <AutoPlan plan={plan}>{(drafts) => <Week plan={plan} drafts={drafts} />}</AutoPlan>
}

/** A draft as an entry, so its leftovers fill slots like a planned cook's. */
const asEntry = (d: PlanDraft): PlanEntry => ({
  id: d.key,
  date: d.date,
  slot: d.slot,
  kind: 'cook',
  title: d.title,
  mealId: d.mealId ?? null,
  recipeId: d.recipeId ?? null,
  noteKind: null,
  stockItemId: null,
  span: d.span,
  leftoverSlot: null,
  people: d.people,
  keyState: {},
  declinedKeys: [],
  householdId: null,
  createdBy: null,
  createdAt: '',
  updatedAt: '',
  rev: 0,
})

type Row = { date: string; slot: PlanSlot } & (
  | { entry: PlanEntry; draft?: PlanDraft }
  | { entry?: undefined; leftoverOf?: PlanEntry }
)

function Week({ plan, drafts }: { plan: PlanData; drafts: DraftControls }) {
  const [params] = useSearchParams()
  const next = params.get('week') === 'next'
  const start = addDays(plan.today, next ? 7 : 0)
  const days = daysFrom(start, 7)
  const { openMeal, openPick, sheets } = usePlanSheets(plan)

  // "Plan the other dinners" on Cook lands here with the sheet to open.
  const location = useLocation()
  const navigate = useNavigate()
  const asked = useRef(false)
  const auto = !!(location.state as { auto?: boolean } | null)?.auto
  useEffect(() => {
    if (!auto || asked.current) return
    asked.current = true
    drafts.open()
    navigate(location.pathname + location.search, { replace: true, state: null })
  }, [auto, drafts, navigate, location.pathname, location.search])

  const derived = drafts.drafts.length
    ? derive(
        [...plan.entries, ...drafts.drafts.map(asEntry)],
        plan.world?.sessions ?? [],
        plan.world?.stock ?? [],
        plan.world?.locations ?? [],
        plan.now,
        15,
      )
    : plan.derived
  const draftById = new Map(drafts.drafts.map((d) => [d.key, d]))

  const rows: Row[] = days.flatMap((date) =>
    visibleSlots(date, derived).flatMap((slot): Row[] => {
      const s = derived.slots.get(slotKey(date, slot))
      if (s?.entries.length)
        return s.entries.map((entry) => ({ date, slot, entry, draft: draftById.get(entry.id) }))
      return [{ date, slot, leftoverOf: s?.leftoverOf }]
    }),
  )

  const emptyDinners = days.filter((d) => {
    const s = derived.slots.get(slotKey(d, 'dinner'))
    return !s?.entries.length && !s?.leftoverOf
  }).length
  const nothing = !plan.entries.some((e) => !plan.derived.cooked.has(e.id) && e.date >= plan.today)
  const end = addDays(start, 6)

  return (
    <Page
      title="Plan"
      actions={
        <>
          <Button asChild variant="secondary" size="icon" aria-label="Back to Cook">
            <Link to="/cook">
              <ArrowLeft aria-hidden />
            </Link>
          </Button>
          <Button asChild variant="secondary" size="icon">
            {next ? (
              <Link to="/cook/plan" replace aria-label="Back to this week">
                <ChevronLeft aria-hidden />
              </Link>
            ) : (
              <Link to="/cook/plan?week=next" replace aria-label="Following week">
                <ChevronRight aria-hidden />
              </Link>
            )}
          </Button>
        </>
      }
    >
      <div className="flex w-full max-w-[640px] flex-col gap-3">
        <p className="t-body-sm -mt-3 m-0 text-ink-muted">
          {weekday(start)} {dayOfMonth(start)} to {weekday(end)} {dayOfMonth(end)}
        </p>
        <Tip id="tip.plan.week" />
        {drafts.drafts.length ? (
          <p className="t-body-sm m-0 text-ink-muted">
            Suggestions only. Nothing is saved until you tap Use plan.
          </p>
        ) : emptyDinners && !next ? (
          <Button variant="secondary" onClick={drafts.open}>
            <Sparkles aria-hidden />
            {nothing
              ? 'Plan it for me'
              : emptyDinners === 1
                ? 'Plan the last dinner for me'
                : `Plan the other ${plural(emptyDinners, 'dinner')} for me`}
          </Button>
        ) : null}
        <Days
          plan={plan}
          rows={rows}
          drafts={drafts}
          spare={derived.spare}
          onMeal={openMeal}
          onPick={openPick}
        />
        {/* One bar at a time: the drafts', else the shopping one, which places itself. */}
        {drafts.drafts.length ? (
          <div className="sticky bottom-[calc(96px+env(safe-area-inset-bottom))] z-20 md:bottom-4">
            <div className="flex items-center gap-2 rounded-lg bg-ink py-2 pr-2 pl-3.5 text-[14px] font-semibold text-bg shadow-sheet">
              <span className="flex-1">{plural(drafts.drafts.length, 'meal')} suggested</span>
              <button
                type="button"
                className="border-0 bg-transparent px-2 font-semibold text-bg"
                onClick={drafts.reshuffle}
              >
                Reshuffle
              </button>
              <Button size="sm" variant="secondary" onClick={drafts.use}>
                Use plan
              </Button>
            </div>
          </div>
        ) : (
          <ShopBar plan={plan} />
        )}
      </div>
      {sheets}
    </Page>
  )
}

function Days({
  plan,
  rows,
  drafts,
  spare,
  onMeal,
  onPick,
}: {
  plan: PlanData
  rows: Row[]
  drafts: DraftControls
  spare: Map<string, number>
  onMeal: (entryId: string) => void
  onPick: (date: string, slot: PlanSlot) => void
}) {
  const members = useMembers()
  const me = useMe().data?.user.id
  const cookOf = (r: Row | undefined) => r && ('leftoverOf' in r ? r.leftoverOf?.id : r.entry?.id)

  return (
    <ul className="m-0 grid list-none grid-cols-[42px_minmax(0,1fr)] gap-x-2 p-0">
      {rows.map((r, i) => {
        const top = rows[i - 1]?.date !== r.date
        const sameDay = rows.filter((x) => x.date === r.date)
        // Lunch first, then breakfast, then dinner: what + most likely means.
        const addable = (['lunch', 'breakfast', 'dinner'] as const).find(
          (slot) => !sameDay.some((x) => x.slot === slot) && !slotOver(r.date, slot, plan.now),
        )
        const labelled = sameDay.length > 1 || r.slot !== 'dinner'
        const joinsPrevious = !r.entry && !!r.leftoverOf && cookOf(rows[i - 1]) === r.leftoverOf.id
        const after = rows[i + 1]
        const joinsNext =
          !!after && !after.entry && !!after.leftoverOf && after.leftoverOf.id === cookOf(r)
        const shape = cn(
          joinsPrevious ? 'border-t border-surface-2' : 'mt-2.5 rounded-t-lg',
          !joinsNext && 'rounded-b-lg',
        )
        return (
          <li key={`${r.date}|${r.slot}|${r.entry?.id ?? ''}`} className="contents">
            <div
              className={cn(
                'pt-4 text-center text-[13px] leading-4 font-semibold',
                r.date === plan.today ? 'text-brand' : 'text-ink-muted',
              )}
            >
              {top && (
                <>
                  {r.date === plan.today ? 'Today' : weekday(r.date)}
                  <b
                    className={cn(
                      'block font-display text-[19px] leading-[22px]',
                      r.date !== plan.today && 'text-ink',
                    )}
                  >
                    {dayOfMonth(r.date)}
                  </b>
                  {addable && (
                    <button
                      type="button"
                      className="mx-auto grid h-9 w-9 place-items-center rounded-md border-0 bg-transparent text-brand"
                      aria-label={`Add another meal on ${weekday(r.date)}`}
                      onClick={() => onPick(r.date, addable)}
                    >
                      <Plus aria-hidden className="size-4" />
                    </button>
                  )}
                </>
              )}
            </div>
            {r.entry && r.draft ? (
              <DraftRow plan={plan} row={r} draft={r.draft} drafts={drafts} shape={shape} />
            ) : r.entry ? (
              <EntryRow
                plan={plan}
                e={r.entry}
                label={labelled ? SLOT_NAMES[r.slot] : undefined}
                spare={spare.get(r.entry.id)}
                planner={members.find((m) => m.id === (r.entry.createdBy ?? me))}
                me={(r.entry.createdBy ?? me) === me}
                shape={shape}
                onClick={() => onMeal(r.entry.id)}
              />
            ) : r.leftoverOf ? (
              <LeftoverRow
                plan={plan}
                cook={r.leftoverOf}
                joined={joinsPrevious}
                label={labelled ? SLOT_NAMES[r.slot] : undefined}
                shape={shape}
                onClick={() => r.leftoverOf && onMeal(r.leftoverOf.id)}
              />
            ) : slotOver(r.date, r.slot, plan.now) ? (
              <div className={cn(cell, shape, 'bg-surface-2 text-ink-muted')}>Nothing planned</div>
            ) : (
              <button
                type="button"
                className={cn(
                  cell,
                  'mt-2.5 rounded-lg border-[1.5px] border-dashed border-border bg-transparent font-semibold text-ink-muted shadow-none',
                )}
                onClick={() => onPick(r.date, r.slot)}
              >
                <Plus aria-hidden className="size-5" />
                Add {r.slot}
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

const cell =
  'flex min-h-[76px] w-full min-w-0 items-center gap-3 border-0 p-3 text-left text-ink shadow-card'

const mealLabel = (label: string | undefined) =>
  label && <span className="text-[12.5px] font-semibold text-ink-muted">{label}</span>

function EntryRow({
  plan,
  e,
  label,
  spare,
  planner,
  me,
  shape,
  onClick,
}: {
  plan: PlanData
  e: PlanEntry
  label?: string
  spare?: number
  planner?: Member
  me: boolean
  shape: string
  onClick: () => void
}) {
  const cooked = plan.derived.cooked.has(e.id)
  const lines = entryLines(plan, e)
  const thaw = thawOf(plan, e)
  const minutes = cooked ? null : minutesOf(plan.world, e)
  const light = !(plan.world && resolveEntry(plan.world, e).recipe)
  const over = slotOver(e.date, e.slot, plan.now)
  return (
    <button
      type="button"
      className={cn(cell, shape, e.kind === 'note' ? 'bg-surface-2 shadow-none' : 'bg-surface')}
      onClick={onClick}
    >
      <EntryTile world={plan.world} entry={e} size={28} className="size-[46px]" />
      <span className="flex min-w-0 flex-1 flex-col">
        {mealLabel(label)}
        <span className="truncate font-semibold">{entryTitle(plan.world, e)}</span>
        {e.kind === 'cook' && (
          <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[13px] leading-[18px] text-ink-muted">
            {minutes ? <span>{minutes} min</span> : null}
            {cooked ? (
              <Badge tone="fresh">
                <Check aria-hidden />
                Cooked
              </Badge>
            ) : over ? null : (
              <NeedChip lines={lines} light={light} />
            )}
            {thaw && (
              <Badge tone="brand">
                <Snowflake aria-hidden />
                Thaw {weekday(thaw.day)}
              </Badge>
            )}
            {spare ? <Badge tone="low">{spare * e.people} spare</Badge> : null}
          </span>
        )}
      </span>
      {e.kind === 'cook' && planner && (
        <span title={`Planned by ${planner.displayName}`} className="flex">
          <Avatar text={initials(planner.displayName)} me={me} />
        </span>
      )}
    </button>
  )
}

function LeftoverRow({
  plan,
  cook,
  joined,
  label,
  shape,
  onClick,
}: {
  plan: PlanData
  cook: PlanEntry
  joined: boolean
  label?: string
  shape: string
  onClick: () => void
}) {
  const where = plan.derived.cooked.has(cook.id)
    ? ' in the fridge'
    : joined
      ? ''
      : ` from ${weekday(cook.date)}`
  return (
    <button
      type="button"
      className={cn(cell, shape, 'bg-surface', joined && 'min-h-[68px] py-2')}
      onClick={onClick}
    >
      <span className="grid w-[46px] shrink-0 place-items-center text-ink-muted">
        <Repeat aria-hidden className="size-5" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        {mealLabel(label)}
        <span className="truncate font-medium">
          {joined ? 'Leftovers' : `Leftover ${entryTitle(plan.world, cook).toLowerCase()}`}
        </span>
        <span className="text-[13px] leading-[18px] text-ink-muted">
          {cook.people} portions{where}
        </span>
      </span>
    </button>
  )
}

function DraftRow({
  plan,
  row,
  draft,
  drafts,
  shape,
}: {
  plan: PlanData
  row: { entry: PlanEntry }
  draft: PlanDraft
  drafts: DraftControls
  shape: string
}) {
  return (
    <div
      className={cn(
        cell,
        shape,
        'items-start bg-surface outline-2 -outline-offset-2 outline-brand outline-dashed',
      )}
    >
      {draft.coverBlob ? (
        <RecipeCover
          recipeId={draft.key}
          coverBlob={draft.coverBlob}
          icon={null}
          size={28}
          w={256}
          alt=""
          className="size-[46px] shrink-0 overflow-hidden rounded-[11px]"
        />
      ) : (
        <EntryTile
          world={drafts.world ?? plan.world}
          entry={row.entry}
          size={28}
          className="size-[46px]"
        />
      )}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-semibold">{draft.title}</span>
        <span className="text-[13px] leading-[18px] text-ink-muted">
          {draft.reasons.join(' · ')}
        </span>
        <span className="mt-2 flex gap-1.5">
          <Button
            size="sm"
            variant={draft.kept ? 'primary' : 'secondary'}
            aria-pressed={draft.kept}
            onClick={() => drafts.keep(draft.key)}
          >
            <Check aria-hidden />
            {draft.kept ? 'Kept' : 'Keep'}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => drafts.swap(draft.key)}>
            <Shuffle aria-hidden />
            Swap
          </Button>
          <Button
            size="sm"
            variant="secondary"
            aria-label="Leave this day empty"
            onClick={() => drafts.remove(draft.key)}
          >
            <X aria-hidden />
          </Button>
        </span>
      </span>
    </div>
  )
}
