import { ArrowDown, ChefHat, ChevronRight, Receipt, Refrigerator, UserPlus, X } from 'lucide-react'
import { Fragment, type ReactNode } from 'react'
import { Link } from 'react-router'
import { Button, cn } from '../../../ui'
import { FoodIcon } from '../../../ui/food-icons'
import { initials } from '../../household/members'
import type { OriginMeta } from './origin'

/** A member's round initials. */
export function Avatar({
  text,
  me,
  className,
}: {
  text: string
  me?: boolean
  className?: string
}) {
  return (
    <span
      aria-hidden
      className={cn(
        'grid size-[18px] shrink-0 place-items-center rounded-full text-[10px] leading-none font-bold',
        me ? 'bg-brand-soft text-brand' : 'bg-soon-bg text-soon',
        className,
      )}
    >
      {text}
    </span>
  )
}

const chipTone = {
  recipe: 'bg-surface-2 text-ink-muted',
  low: 'bg-low-bg text-low',
  out: 'bg-expired-bg text-expired',
} as const
const chipIcon = { recipe: ChefHat, low: ArrowDown, out: X } as const

/** The row's "where it came from" line: avatar + who/when, or a recipe / ran out / low chip. */
export function OriginLine({ meta }: { meta: OriginMeta }) {
  if (meta.kind === 'person')
    return (
      <span className="flex min-w-0 items-center gap-1.5" data-origin="person">
        <Avatar text={meta.initials} me={meta.me} />
        <span className="truncate">{meta.text}</span>
      </span>
    )
  const Icon = chipIcon[meta.kind]
  return (
    <span
      data-origin={meta.kind}
      className={cn(
        'inline-flex min-w-0 items-center gap-1 rounded-full px-2 py-[3px] text-[12px] leading-4 font-semibold',
        chipTone[meta.kind],
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="truncate">{meta.text}</span>
    </span>
  )
}

/** The new-since-you-looked dot. */
export function NewDot() {
  return (
    <span className="size-2 shrink-0 rounded-full bg-brand" role="img" aria-label="New">
      <span className="sr-only">New</span>
    </span>
  )
}

const sep = <span className="text-border">·</span>

export type SummaryParts = {
  added?: { text: string; names: string[]; onClick: () => void }
  useSoon?: number
  tonight?: { title: string }
  /** ux-7: "Sam is shopping at Lidl now" replaces the row when a member shares a trip. */
  presence?: ReactNode
  /** With meal planning on: the thaw line, first in the row. It may render nothing. */
  thaw?: ReactNode
}

/**
 * The one summary line under the field (never a stack of cards): who added what since you
 * looked, what to use soon (→ Kitchen) and tonight's recipe (→ Cook). Hidden when empty.
 */
export function SummaryRow({ added, useSoon, tonight, presence, thaw }: SummaryParts) {
  const parts: [string, ReactNode][] = []
  if (added)
    parts.push([
      'added',
      <button
        key="added"
        type="button"
        onClick={added.onClick}
        className="flex shrink-0 items-center gap-1.5 border-0 bg-transparent p-0 font-semibold whitespace-nowrap text-ink"
      >
        {added.names.slice(0, 2).map((n) => (
          <Avatar key={n} text={initials(n)} />
        ))}
        {added.text}
      </button>,
    ])
  if (useSoon)
    parts.push([
      'soon',
      <Link
        key="soon"
        to="/kitchen?show=soon"
        className="shrink-0 font-semibold whitespace-nowrap text-soon no-underline"
      >
        {useSoon} use soon
      </Link>,
    ])
  if (tonight)
    parts.push([
      'tonight',
      <Link
        key="tonight"
        to="/cook"
        className="flex min-w-0 flex-1 items-center gap-1 font-semibold text-ink no-underline"
      >
        <span className="truncate">Tonight: {tonight.title}</span>
        <ChevronRight aria-hidden className="size-4 shrink-0 text-ink-muted" />
      </Link>,
    ])
  if (!presence && !thaw && parts.length === 0) return null
  return (
    <section
      aria-label="Summary"
      className="flex min-h-11 items-center gap-1.5 overflow-hidden rounded-md border border-border bg-surface px-2.5 py-2 text-[13px] empty:hidden"
    >
      {presence ?? (
        <>
          {thaw}
          {parts.map(([key, node], i) => (
            <Fragment key={key}>
              {/* Before the first part only when the thaw line drew something. */}
              {i > 0 ? sep : thaw && <span className="text-border first:hidden">·</span>}
              {node}
            </Fragment>
          ))}
        </>
      )}
    </section>
  )
}

export type Staple = { key: string; name: string; icon: string; onAdd: () => void }

/** A brand-new household's List: fill the kitchen first, the usual staples, invite, receipt. */
export function EmptyList({
  kitchenEmpty,
  staples,
  inviteTo,
}: {
  kitchenEmpty: boolean
  staples: Staple[]
  inviteTo: string
}) {
  const card = 'flex flex-col gap-3 rounded-[16px] bg-surface p-[18px] shadow-card'
  return (
    <>
      {kitchenEmpty && (
        <section
          aria-label="Fill your kitchen"
          className="flex flex-col gap-2.5 rounded-[18px] bg-brand p-[18px] text-on-brand"
        >
          <h2 className="m-0 font-display text-[22px] leading-7">Fill your kitchen first</h2>
          <p className="m-0 text-[14px] leading-5 opacity-90">
            Go shelf by shelf: scan barcodes, search, or tap suggestions. Rough is fine. About 5
            minutes.
          </p>
          <Button asChild className="self-start bg-on-brand text-brand hover:bg-on-brand/90">
            <Link to="/kitchen/fill">
              <Refrigerator aria-hidden />
              Start
            </Link>
          </Button>
        </section>
      )}
      <section aria-label="Nothing on the list" className={card}>
        <h2 className="m-0 font-display text-[20px] leading-[26px]">Nothing on the list</h2>
        <p className="m-0 text-[14px] leading-5 text-ink-muted">
          Type above, or tap the usual ones:
        </p>
        <div className="flex flex-wrap gap-2">
          {staples.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={s.onAdd}
              className="inline-flex h-[38px] items-center gap-1.5 rounded-full border-[1.5px] border-border bg-surface px-3.5 text-[14px] font-semibold text-ink"
            >
              <FoodIcon k={s.icon} size={16} />
              {s.name}
            </button>
          ))}
        </div>
      </section>
      <section aria-label="Shop together" className={cn(card, 'flex-row items-center')}>
        <span className="grid size-11 shrink-0 place-items-center rounded-[12px] bg-brand-soft text-brand">
          <UserPlus aria-hidden className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-bold">Shop together</div>
          <p className="m-0 text-[14px] leading-5 text-ink-muted">
            One list and one kitchen for the house.
          </p>
        </div>
        <Button asChild size="sm" variant="secondary">
          <Link to={inviteTo}>Invite</Link>
        </Button>
      </section>
      <section aria-label="Just shopped?" className={cn(card, 'flex-row items-center')}>
        <span className="grid size-11 shrink-0 place-items-center rounded-[12px] bg-surface-2 text-ink">
          <Receipt aria-hidden className="size-6" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-bold">Just shopped?</div>
          <p className="m-0 text-[14px] leading-5 text-ink-muted">
            Snap the receipt and it all lands in Kitchen.
          </p>
        </div>
        <Button asChild size="sm" variant="ghost">
          <Link to="/capture?tab=receipt">Snap</Link>
        </Button>
      </section>
    </>
  )
}
