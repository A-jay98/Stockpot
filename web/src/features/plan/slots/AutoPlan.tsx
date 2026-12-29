import { useQueryClient } from '@tanstack/react-query'
import { useLiveQuery } from 'dexie-react-hooks'
import { Sparkles } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { dispatch } from '../../../offline/outbox'
import type { PlanSlot } from '../../../offline/replica'
import { Button, cn, Segmented, Sheet, SheetContent, Stepper, toast } from '../../../ui'
import { addDays } from '../../inventory/dates'
import { loadCatalogue } from '../../recipes/catalogue'
import { type DiscoverRecipe, loadDiscoverRecipe, saveDiscover } from '../../recipes/discover'
import { addPlan, planPrefs } from '../actions'
import { plural, SLOT_NAMES, weekday } from '../labels'
import { autoPlan, choicesFor, type Draft, draftOf } from '../logic/auto'
import { type Candidate, ownCandidates } from '../logic/rank'
import { shortlist } from '../logic/shortlist'
import { daysFrom, SLOTS, slotKey, slotOver } from '../logic/slots'
import type { PlanPrefs, PlanWorld } from '../logic/world'
import type { DraftControls, PlanData } from '../types'
import { loadWorld } from '../usePlan'

/** A slow connection must not hold the plan back: the new recipe is left out instead. */
const WAIT_MS = 6000

type Suggestion = {
  drafts: Draft[]
  kept: Set<string>
  /** What Swap already showed, per draft. */
  seen: Map<string, Set<string>>
  /** The slots asked for, less the ones someone emptied. */
  slots: { date: string; slot: PlanSlot }[]
  skip: number
  world: PlanWorld
  candidates: Candidate[]
  /** All recipes details, to save the chosen one. */
  fresh: Map<string, DiscoverRecipe>
}

/** "Plan it for me": the options sheet, and drafts that stay on this device until "Use plan". */
export function AutoPlan({
  plan,
  children,
}: {
  plan: PlanData
  children: (drafts: DraftControls) => ReactNode
}) {
  const [open, setOpen] = useState(false)
  const [state, setState] = useState<Suggestion>()
  const [busy, setBusy] = useState(false)
  const newOnes = useNewRecipes()
  const navigate = useNavigate()
  const using = useRef(false)
  // Closing the sheet or leaving the page drops a suggestion still loading.
  const run = useRef(0)
  useEffect(() => () => void run.current++, [])
  const show = (o: boolean) => {
    if (!o) run.current++
    setOpen(o)
  }

  const filled = (date: string, slot: PlanSlot) => {
    const s = plan.derived.slots.get(slotKey(date, slot))
    return !!s && (s.entries.length > 0 || !!s.leftoverOf)
  }
  // Someone may have planned a slot since, or it is over by now.
  const live = (state?.drafts ?? []).filter(
    (d) => !filled(d.date, d.slot) && !slotOver(d.date, d.slot, plan.now),
  )

  const suggest = async (slots: Suggestion['slots'], prefs: PlanPrefs) => {
    const mine = ++run.current
    setBusy(true)
    try {
      await dispatch('plan.prefs.set', prefs)
      const world = { ...(await loadWorld()), prefs }
      const fresh = slots.some((s) => s.slot === 'dinner') ? await newOnes(world) : new Map()
      const candidates = [...ownCandidates(world), ...[...fresh.values()].map(asCandidate)]
      if (mine !== run.current) return
      const drafts = autoPlan({ slots, world, candidates, now: plan.now })
      setOpen(false)
      if (!drafts.length) {
        toast({ title: 'Nothing to suggest yet. Add a meal or a recipe first.' })
        return
      }
      setState({
        drafts,
        kept: new Set(),
        seen: new Map(),
        slots,
        skip: 0,
        world,
        candidates,
        fresh,
      })
      navigate('/cook/plan', { replace: true })
    } finally {
      setBusy(false)
    }
  }

  /** The plan and Kitchen may have changed since the suggestion was made. */
  const current = async () => {
    const latest = await loadWorld()
    return (s: Suggestion) => {
      const world = { ...latest, prefs: s.world.prefs }
      const candidates = [...ownCandidates(world), ...[...s.fresh.values()].map(asCandidate)]
      return { world, candidates }
    }
  }

  const controls: DraftControls = {
    drafts: live.map((d) => ({
      key: d.id,
      date: d.date,
      slot: d.slot,
      title: d.title,
      mealId: d.mealId ?? undefined,
      recipeId: d.candidate.source === 'discover' ? undefined : (d.recipeId ?? undefined),
      coverBlob: state?.fresh.get(d.candidate.id)?.coverBlob ?? undefined,
      span: d.span,
      people: d.people,
      reasons: d.reasons,
      kept: !!state?.kept.has(d.id),
    })),
    world: state?.world,
    open: () => setOpen(true),
    keep: (key) =>
      setState((s) => {
        if (!s) return s
        const kept = new Set(s.kept)
        if (!kept.delete(key)) kept.add(key)
        return { ...s, kept }
      }),
    swap: (key) =>
      void current().then((now) =>
        setState((s) => {
          const old = s?.drafts.find((d) => d.id === key)
          if (!s || !old) return s
          const { world, candidates } = now(s)
          const others = s.drafts.filter((d) => d !== old)
          const choices = choicesFor(old, world, candidates, others, plan.now).filter(
            (r) => r.candidate.id !== old.candidate.id,
          )
          let seen = new Set(s.seen.get(key)).add(old.candidate.id)
          let next = choices.find((r) => !seen.has(r.candidate.id))
          // All shown once: start over.
          if (!next) {
            seen = new Set([old.candidate.id])
            next = choices[0]
          }
          if (!next) return s
          const swapped = draftOf(old, next, world, plan.now)
          return {
            ...s,
            world,
            candidates,
            drafts: s.drafts.map((d) => (d === old ? swapped : d)),
            seen: new Map(s.seen).set(key, seen),
          }
        }),
      ),
    remove: (key) =>
      setState((s) => {
        const gone = s?.drafts.find((d) => d.id === key)
        if (!s || !gone) return s
        return {
          ...s,
          drafts: s.drafts.filter((d) => d !== gone),
          slots: s.slots.filter((x) => x.date !== gone.date || x.slot !== gone.slot),
        }
      }),
    reshuffle: () =>
      void current().then((now) =>
        setState((s) => {
          if (!s) return s
          const { world, candidates } = now(s)
          const skip = s.skip + 1
          const shown = new Set(live.map((d) => d.id))
          const kept = s.drafts.filter((d) => s.kept.has(d.id) && shown.has(d.id))
          const drafts = autoPlan({ ...s, world, candidates, now: plan.now, skip, kept })
          return { ...s, world, candidates, skip, drafts }
        }),
      ),
    use: () => {
      if (using.current || !state) return
      using.current = true
      const save = async () => {
        const entries = []
        for (const d of live) {
          const found = state.fresh.get(d.candidate.id)
          entries.push({
            date: d.date,
            slot: d.slot,
            title: d.title,
            span: d.span,
            people: d.people,
            ...(d.mealId
              ? { mealId: d.mealId }
              : { recipeId: found ? await saveDiscover(found) : (d.recipeId as string) }),
          })
        }
        await addPlan(entries)
        setState(undefined)
      }
      void save().finally(() => {
        using.current = false
      })
    },
  }

  return (
    <>
      {children(controls)}
      <Sheet open={open} onOpenChange={show}>
        {open && <Options plan={plan} filled={filled} busy={busy} onSuggest={suggest} />}
      </Sheet>
    </>
  )
}

const asCandidate = (r: DiscoverRecipe): Candidate => ({
  source: 'discover',
  id: r.id,
  title: r.title,
  tags: r.tags,
  category: r.category,
  minutes: r.totalMinutes,
  servings: r.servings,
  lines: r.lines,
})

/** The All recipes dinners with the most in the Kitchen; none when offline or too slow. */
function useNewRecipes() {
  const qc = useQueryClient()
  return async (world: PlanWorld): Promise<Map<string, DiscoverRecipe>> => {
    if (!navigator.onLine) return new Map()
    const saved = new Set(
      [...world.recipes.values()].flatMap((r) => (r.saved && r.sourceUrl ? [r.sourceUrl] : [])),
    )
    const load = async () => {
      const found = shortlist(await loadCatalogue(qc), saved)
      const full = await Promise.allSettled(found.map((r) => loadDiscoverRecipe(qc, r.id)))
      return new Map(
        full.flatMap((r) => (r.status === 'fulfilled' ? [[r.value.id, r.value] as const] : [])),
      )
    }
    const late = new Promise<Map<string, DiscoverRecipe>>((done) =>
      setTimeout(() => done(new Map()), WAIT_MS),
    )
    return Promise.race([load().catch(() => new Map<string, DiscoverRecipe>()), late])
  }
}

const TIMES = [
  { value: '30', label: '30 min' },
  { value: '45', label: '45 min' },
  { value: 'any', label: 'Any' },
]

function Options({
  plan,
  filled,
  busy,
  onSuggest,
}: {
  plan: PlanData
  filled: (date: string, slot: PlanSlot) => boolean
  busy: boolean
  onSuggest: (slots: { date: string; slot: PlanSlot }[], prefs: PlanPrefs) => void
}) {
  const empty = daysFrom(plan.today, 7).flatMap((date) =>
    SLOTS.filter((slot) => !filled(date, slot) && !slotOver(date, slot, plan.now)).map((slot) => ({
      date,
      slot,
    })),
  )
  const [slot, setSlot] = useState<PlanSlot>('dinner')
  // Empty dinners are asked for unless tapped off; other meals only when tapped on.
  const [tapped, setTapped] = useState(new Set<string>())
  const [changed, setChanged] = useState<Partial<PlanPrefs>>({})
  const prefs = usePrefs(changed)

  const isOn = (x: { date: string; slot: PlanSlot }) =>
    (x.slot === 'dinner') !== tapped.has(slotKey(x.date, x.slot))
  const chosen = empty.filter(isOn)
  const dinners = chosen.filter((x) => x.slot === 'dinner').length
  const count = prefs ? Math.ceil(dinners / prefs.dinnerSpan) + chosen.length - dinners : 0

  const toggle = (key: string) =>
    setTapped((t) => {
      const next = new Set(t)
      if (!next.delete(key)) next.add(key)
      return next
    })
  const days = empty.filter((x) => x.slot === slot)

  return (
    <SheetContent title="Plan it for me">
      {prefs && (
        <>
          <Heading>What to fill</Heading>
          <Segmented<PlanSlot>
            aria-label="Meal"
            value={slot}
            onValueChange={setSlot}
            options={SLOTS.map((s) => {
              const n = chosen.filter((x) => x.slot === s).length
              return { value: s, label: n ? `${SLOT_NAMES[s]} · ${n}` : SLOT_NAMES[s] }
            })}
          />
          <div className="flex flex-wrap gap-2">
            {days.map((x) => (
              <button
                key={x.date}
                type="button"
                aria-pressed={isOn(x)}
                className={cn(
                  'min-h-11 rounded-full border-0 px-4 font-semibold',
                  isOn(x) ? 'bg-ink text-bg' : 'bg-surface-2 text-ink',
                )}
                onClick={() => toggle(slotKey(x.date, x.slot))}
              >
                {weekday(x.date)}
                {x.date >= addDays(plan.today, 7) && ' next'}
              </button>
            ))}
            {!days.length && (
              <span className="t-body-sm text-ink-muted">All of these are planned.</span>
            )}
          </div>
          <Heading>One dinner cook covers</Heading>
          <Segmented
            aria-label="One dinner cook covers"
            value={String(prefs.dinnerSpan)}
            onValueChange={(v) => setChanged((c) => ({ ...c, dinnerSpan: Number(v) }))}
            options={[1, 2, 3].map((n) => ({ value: String(n), label: plural(n, 'dinner') }))}
          />
          <Heading>Longest cook, Monday to Thursday</Heading>
          <Segmented
            aria-label="Longest cook, Monday to Thursday"
            value={String(prefs.weekdayMaxMinutes ?? 'any')}
            onValueChange={(v) =>
              setChanged((c) => ({ ...c, weekdayMaxMinutes: v === 'any' ? null : Number(v) }))
            }
            options={TIMES}
          />
          <div className="flex items-center gap-3">
            <span className="flex flex-1 flex-col">
              <span className="font-semibold">People</span>
              <span className="t-body-sm text-ink-muted">Remembered for next time</span>
            </span>
            <Stepper
              label="people"
              value={String(prefs.people)}
              onMinus={() => setChanged((c) => ({ ...c, people: Math.max(1, prefs.people - 1) }))}
              onPlus={() => setChanged((c) => ({ ...c, people: Math.min(12, prefs.people + 1) }))}
            />
          </div>
          <Button disabled={!count || busy} onClick={() => onSuggest(chosen, prefs)}>
            <Sparkles aria-hidden />
            Suggest {plural(count, 'meal')}
          </Button>
        </>
      )}
    </SheetContent>
  )
}

/** The remembered options with what was changed here. */
function usePrefs(changed: Partial<PlanPrefs>): PlanPrefs | undefined {
  const saved = useLiveQuery(planPrefs)
  if (!saved) return undefined
  const { people, dinnerSpan, weekdayMaxMinutes } = saved
  return { people, dinnerSpan, weekdayMaxMinutes, ...changed }
}

const Heading = ({ children }: { children: ReactNode }) => (
  <span className="t-label -mb-2 text-ink-muted">{children}</span>
)
