import { Lightbulb, X } from 'lucide-react'
import { useEffect } from 'react'
import { Button, cn } from '../../ui'
import { type TipId, tips } from './registry'
import {
  enqueueTip,
  tipDue,
  useOnboardingState,
  useReplaying,
  useTipTurn,
  useUpdateOnboarding,
} from './state'

/**
 * A one-time hint, shown in place the first time someone reaches a feature.
 * Never blocks: it sits in the page flow, and only one shows at a time.
 */
export function Tip({ id, className }: { id: TipId; className?: string }) {
  const o = useOnboardingState().data
  const due = o !== undefined && tipDue(o, id)
  const replaying = useReplaying()
  const turn = useTipTurn()
  const update = useUpdateOnboarding()
  useEffect(() => (due ? enqueueTip(id) : undefined), [due, id])
  if (!due || replaying || turn !== id) return null
  const tip = tips[id]
  const dismiss = () => update.mutate({ seen: { [id]: 1 } })
  return (
    <aside
      aria-label="Tip"
      className={cn(
        'flex items-start gap-3 rounded-lg bg-brand-soft p-3.5 text-ink animate-fade-in',
        className,
      )}
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-surface text-brand [&_svg]:size-[18px]">
        <Lightbulb aria-hidden />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <b className="text-[15px]">{tip.title}</b>
        <p className="t-body-sm m-0 text-ink-muted">{tip.body}</p>
        <Button variant="link" size="sm" className="mt-1 self-start" onClick={dismiss}>
          Got it
        </Button>
      </div>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Dismiss tip"
        className="-m-1.5"
        onClick={dismiss}
      >
        <X />
      </Button>
    </aside>
  )
}
