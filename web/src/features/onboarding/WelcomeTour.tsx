import { Dialog as D } from 'radix-ui'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Mark } from '../../app/Logo'
import { Button, cn } from '../../ui'
import { type TourCard, tourCards } from './registry'
import {
  dueTourCards,
  endReplay,
  tourDone,
  useOnboardingState,
  useReplaying,
  useUpdateOnboarding,
} from './state'

// Art colours cycle through the food-state tokens so each card reads differently.
const tones = [
  'bg-brand-soft text-brand',
  'bg-fresh-bg text-fresh',
  'bg-brand-soft text-brand',
  'bg-soon-bg text-soon',
  'bg-low-bg text-low',
]

/**
 * The welcome tour: a few swipeable cards on someone's first visit (or the
 * cards added since the tour they saw). Skipping counts as done.
 */
export function WelcomeTour() {
  const o = useOnboardingState().data
  const replaying = useReplaying()
  const update = useUpdateOnboarding()
  const due = useMemo(() => (o ? dueTourCards(o) : []), [o])
  const cards = replaying ? tourCards : due
  const open = cards.length > 0
  const close = () => {
    if (replaying) endReplay()
    else if (o) update.mutate(tourDone(o))
  }
  return (
    <D.Root open={open} onOpenChange={(v) => !v && close()}>
      {open && <Tour key={replaying ? 'replay' : 'due'} cards={cards} onDone={close} />}
    </D.Root>
  )
}

function Tour({ cards, onDone }: { cards: TourCard[]; onDone: () => void }) {
  const [i, setI] = useState(0)
  const track = useRef<HTMLDivElement>(null)
  const last = i === cards.length - 1
  const go = (n: number) => {
    const el = track.current
    el?.scrollTo?.({ left: n * el.clientWidth, behavior: 'smooth' })
    setI(n)
  }
  // Swiping moves the dots too.
  useEffect(() => {
    const el = track.current
    if (!el) return
    const onScroll = () => setI(Math.round(el.scrollLeft / Math.max(1, el.clientWidth)))
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [])
  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-40 bg-scrim animate-fade-in" />
      <D.Content
        className="fixed inset-x-3 top-1/2 z-50 mx-auto flex max-h-[92dvh] max-w-[420px] -translate-y-1/2 flex-col overflow-hidden rounded-xl bg-surface shadow-sheet outline-none animate-dialog-in"
        aria-describedby={undefined}
        // Focus the panel, not Skip, so no focus ring greets people on a phone.
        onOpenAutoFocus={(e) => {
          e.preventDefault()
          ;(e.currentTarget as HTMLElement | null)?.focus()
        }}
      >
        <D.Title className="sr-only">Welcome tour</D.Title>
        <div
          ref={track}
          className="flex snap-x snap-mandatory overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {cards.map((c, n) => (
            <section
              key={c.id}
              aria-roledescription="slide"
              aria-label={`${n + 1} of ${cards.length}`}
              aria-hidden={n !== i}
              className="flex w-full shrink-0 snap-center flex-col items-center gap-3 px-6 pt-8 pb-2 text-center"
            >
              <span
                className={cn(
                  'mb-2 grid size-28 place-items-center rounded-full [&_svg]:size-14',
                  tones[n % tones.length],
                )}
              >
                {c.id === 'welcome' ? <Mark className="size-16" /> : <c.icon aria-hidden />}
              </span>
              <h2 className="t-title-lg m-0">{c.title}</h2>
              <p className="t-body m-0 text-ink-muted">{c.body}</p>
            </section>
          ))}
        </div>
        <div className="flex justify-center gap-1.5 py-4" aria-hidden>
          {cards.map((c, n) => (
            <span
              key={c.id}
              className={cn(
                'h-2 rounded-full transition-all',
                n === i ? 'w-5 bg-brand' : 'w-2 bg-border',
              )}
            />
          ))}
        </div>
        <div className="flex gap-2.5 border-t border-border px-4 pt-3 pb-[max(12px,env(safe-area-inset-bottom))]">
          {last ? (
            <Button block onClick={onDone}>
              Get started
            </Button>
          ) : (
            <>
              <Button variant="ghost" className="flex-1" onClick={onDone}>
                Skip
              </Button>
              <Button className="flex-1" onClick={() => go(i + 1)}>
                Next
              </Button>
            </>
          )}
        </div>
      </D.Content>
    </D.Portal>
  )
}
